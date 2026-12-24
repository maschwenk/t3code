import type { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type {
  ResourceMonitorThreadUsageEvent,
  ResourceMonitorThreadUsageProcess,
  ThreadLoad as ThreadLoadSnapshot,
  ThreadLoadEntry,
  ThreadLoadFloors,
  ThreadLoadReason,
  ThreadLoadTokens,
  ThreadLoadUsage,
} from "@t3tools/contracts/resourceTelemetry";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { THREAD_LOAD_REASONS } from "@t3tools/contracts/resourceTelemetry";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as ThreadSpend from "./ThreadSpend.ts";

/** The 90th percentile of a week of busy thread-hours, measured at $16.33. */
const SPEND_FLOOR_USD_PER_HOUR = 15;
const GiB = 1024 ** 3;
export const THREAD_LOAD_FLOORS: ThreadLoadFloors = {
  cpuCores: 1,
  memoryBytes: 4 * GiB,
  usdPerHour: SPEND_FLOOR_USD_PER_HOUR,
};
const SAMPLE_INTERVAL_MS = 30_000;
// A later sample starts over, since its CPU would no longer be the last minute's.
const MAX_SAMPLE_GAP_MS = 75_000;
// With no earlier sample to compare against, a second one this soon gives the first CPU reading.
const BASELINE_GAP = "5 seconds";
const MAX_ENTRIES = 10;
/**
 * A floor a family was published over keeps it published down to this share of that floor, so a
 * thread hovering at a floor does not make its badge blink every sample.
 */
const HOLD_RATIO = 0.8;
const MAX_CHILDREN = 5;
const MAX_TOP_PROCESSES = 3;
const MAX_LINEAGE_DEPTH = 16;
const MEMORY_STEP_BYTES = 100 * 1024 ** 2;

type Lineages = ReadonlyMap<ThreadId, OrchestrationV2AppThreadLineage | null>;

export class ThreadLoad extends Context.Service<
  ThreadLoad,
  {
    /** Changes only; samples every 30 seconds while someone listens. */
    readonly stream: Stream.Stream<ThreadLoadSnapshot>;
  }
>()("t3/resourceTelemetry/ThreadLoad") {}

const processKey = (process: Pick<ResourceMonitorThreadUsageProcess, "pid" | "startTimeMs">) =>
  `${process.pid}:${process.startTimeMs}`;

const isThreadId = Schema.is(ThreadId);

// A counter that went backwards was reset (macOS clears reaped-child time on exec): count it anew.
const growth = (now: number, before: number | undefined) =>
  before === undefined || now < before ? now : now - before;

interface TrackedProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly cpuTimeMs: number;
  readonly childCpuTimeMs: number;
}

interface CpuTracker {
  readonly sampledAt: number;
  readonly processes: ReadonlyMap<string, TrackedProcess>;
  /** Exited children's last CPU totals, by parent, until the parent's reaped-child time shows them. */
  readonly unreaped: ReadonlyMap<string, number>;
}

interface CpuInterval {
  readonly elapsedMs: number;
  readonly cpuMsByProcess: ReadonlyMap<string, number>;
}

export interface ThreadLoadState {
  readonly tracker: CpuTracker | null;
  /** The interval before the latest, so CPU covers about a minute. */
  readonly previous:
    | (CpuInterval & { readonly cpuMsByThread: ReadonlyMap<ThreadId, number> })
    | null;
  /** What each family published last sample was over; it holds those down to `HOLD_RATIO`. */
  readonly published: ReadonlyMap<ThreadId, ReadonlyArray<ThreadLoadReason>>;
}

export const initialThreadLoadState: ThreadLoadState = {
  tracker: null,
  previous: null,
  published: new Map(),
};

/**
 * CPU each process used since the previous sample, reaped children included. A parent's
 * reaped-child time grows by an exited child's whole total, which the child's own samples
 * already counted up to its last one, so that much is taken back off the parent.
 */
function advanceCpu(
  previous: CpuTracker | null,
  usage: ResourceMonitorThreadUsageEvent,
): { readonly tracker: CpuTracker; readonly interval: CpuInterval | null } {
  const processes = new Map(
    usage.processes.map((process): [string, TrackedProcess] => [
      processKey(process),
      {
        pid: process.pid,
        ppid: process.ppid,
        cpuTimeMs: process.cpuTimeMs,
        childCpuTimeMs: process.childCpuTimeMs,
      },
    ]),
  );
  const elapsedMs = previous === null ? 0 : usage.sampledAtUnixMs - previous.sampledAt;
  if (previous === null || elapsedMs <= 0 || elapsedMs > MAX_SAMPLE_GAP_MS) {
    return {
      tracker: { sampledAt: usage.sampledAtUnixMs, processes, unreaped: new Map() },
      interval: null,
    };
  }
  const keyByPid = new Map(usage.processes.map((process) => [process.pid, processKey(process)]));
  const unreaped = new Map(previous.unreaped);
  for (const [key, exited] of previous.processes) {
    if (processes.has(key)) continue;
    const parentKey = keyByPid.get(exited.ppid);
    if (parentKey === undefined || !previous.processes.has(parentKey)) continue;
    unreaped.set(
      parentKey,
      (unreaped.get(parentKey) ?? 0) + exited.cpuTimeMs + exited.childCpuTimeMs,
    );
  }
  const cpuMsByProcess = new Map<string, number>();
  const nextUnreaped = new Map<string, number>();
  for (const process of usage.processes) {
    const key = processKey(process);
    const before = previous.processes.get(key);
    // First seen but started before the previous sample: this sample is only its baseline.
    if (before === undefined && process.startTimeMs <= previous.sampledAt) continue;
    const own = growth(process.cpuTimeMs, before?.cpuTimeMs);
    const reaped = growth(process.childCpuTimeMs, before?.childCpuTimeMs);
    const pending = unreaped.get(key) ?? 0;
    const counted = Math.min(reaped, pending);
    if (pending > counted) nextUnreaped.set(key, pending - counted);
    const cpuMs = own + reaped - counted;
    if (cpuMs > 0) cpuMsByProcess.set(key, cpuMs);
  }
  return {
    tracker: { sampledAt: usage.sampledAtUnixMs, processes, unreaped: nextUnreaped },
    interval: { elapsedMs, cpuMsByProcess },
  };
}

/**
 * The thread each process counts against: its own `T3CODE_THREAD_ID` when this server knows the
 * thread, else its nearest ancestor's. A T3 dev server an agent started passes its own threads'
 * ids to its agents, so their processes count against the thread that started the dev server.
 */
function attributeProcesses(
  processes: ReadonlyArray<ResourceMonitorThreadUsageProcess>,
  lineages: Lineages,
): ReadonlyMap<number, ThreadId> {
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const owners = new Map<number, ThreadId | null>();
  const ownThread = (process: ResourceMonitorThreadUsageProcess) =>
    process.threadId !== null && isThreadId(process.threadId) && lineages.get(process.threadId)
      ? process.threadId
      : null;
  for (const process of processes) {
    const chain = new Set<number>();
    let owner: ThreadId | null = null;
    for (
      let current: ResourceMonitorThreadUsageProcess | undefined = process;
      current !== undefined && !chain.has(current.pid);
      current = byPid.get(current.ppid)
    ) {
      const known = owners.get(current.pid);
      if (known !== undefined) {
        owner = known;
        break;
      }
      chain.add(current.pid);
      owner = ownThread(current);
      if (owner !== null) break;
    }
    for (const pid of chain) owners.set(pid, owner);
  }
  return new Map(
    [...owners].flatMap(([pid, owner]) => (owner === null ? [] : [[pid, owner] as const])),
  );
}

/** Subagents and side chats show inside their parent's row, so they roll up into it. */
function familyRoot(threadId: ThreadId, lineages: Lineages): ThreadId {
  let current = threadId;
  for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth++) {
    const lineage = lineages.get(current);
    if (!lineage || isListedThreadLineage(lineage) || lineage.parentThreadId === null) break;
    if (!lineages.get(lineage.parentThreadId)) break;
    current = lineage.parentThreadId;
  }
  return current;
}

interface Usage {
  readonly cpuCores: number;
  readonly memoryBytes: number;
  readonly usdPerHour: number;
}

interface MemberLoad extends Usage {
  readonly threadId: ThreadId;
  readonly tokens: ThreadLoadTokens;
}

interface ProcessLoad {
  readonly name: string;
  readonly threadId: ThreadId;
  readonly cpuCores: number;
  readonly memoryBytes: number;
  /** The parent of its topmost sampled ancestor: 1 once that ancestor was orphaned. */
  readonly rootPpid: number;
}

/** A root thread and its children over at least one floor, before rounding. */
export interface FamilyLoad extends Usage {
  readonly threadId: ThreadId;
  readonly own: Usage;
  readonly tokens: ThreadLoadTokens;
  readonly reasons: ReadonlyArray<ThreadLoadReason>;
  /** Root first; every thread whose processes or spend counted. */
  readonly memberIds: ReadonlyArray<ThreadId>;
  /** Heaviest first. */
  readonly children: ReadonlyArray<MemberLoad>;
  /** Heaviest first. */
  readonly processes: ReadonlyArray<ProcessLoad>;
}

const ZERO_TOKENS: ThreadLoadTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

const addTokens = (left: ThreadLoadTokens, right: ThreadLoadTokens): ThreadLoadTokens => ({
  input: left.input + right.input,
  cacheRead: left.cacheRead + right.cacheRead,
  cacheWrite: left.cacheWrite + right.cacheWrite,
  output: left.output + right.output,
});

/** Ranked by exact size relative to each floor. */
const weight = (usage: Usage) =>
  Math.max(
    usage.cpuCores / THREAD_LOAD_FLOORS.cpuCores,
    usage.memoryBytes / THREAD_LOAD_FLOORS.memoryBytes,
    usage.usdPerHour / THREAD_LOAD_FLOORS.usdPerHour,
  );

const heaviestFirst = <T extends Usage & { readonly threadId: ThreadId }>(left: T, right: T) =>
  weight(right) - weight(left) || left.threadId.localeCompare(right.threadId);

/** Processes have no spend, so only CPU and memory rank them. */
const heaviestProcessFirst = (left: ProcessLoad, right: ProcessLoad) =>
  weight({ ...right, usdPerHour: 0 }) - weight({ ...left, usdPerHour: 0 }) ||
  left.name.localeCompare(right.name);

/**
 * Folds one sidecar sample into the state and returns the families over a floor, heaviest first.
 * `lineages` covers every thread id in the sample, in `spend` and in the state's previous interval
 * (null for threads this server does not know), plus the parents a subagent walk needs.
 */
export function measureThreadLoad(
  state: ThreadLoadState,
  input: {
    readonly usage: ResourceMonitorThreadUsageEvent;
    readonly lineages: Lineages;
    readonly spend: ReadonlyMap<ThreadId, ThreadSpend.ThreadSpendWindow>;
  },
): { readonly state: ThreadLoadState; readonly families: ReadonlyArray<FamilyLoad> } {
  const { usage, lineages } = input;
  const { tracker, interval } = advanceCpu(state.tracker, usage);
  const previous = interval === null ? null : state.previous;
  const windowMs = interval === null ? 0 : interval.elapsedMs + (previous?.elapsedMs ?? 0);
  const cores = (cpuMs: number) => (windowMs > 0 ? cpuMs / windowMs : 0);
  const owners = attributeProcesses(usage.processes, lineages);
  const byPid = new Map(usage.processes.map((process) => [process.pid, process]));
  const rootPpid = (pid: number) => {
    let current = byPid.get(pid);
    for (let depth = 0; current !== undefined && depth < 64; depth++) {
      const parent = byPid.get(current.ppid);
      if (parent === undefined) return current.ppid;
      current = parent;
    }
    return current?.ppid ?? 0;
  };

  const members = new Map<
    ThreadId,
    { cpuMs: number; memoryBytes: number; usdPerHour: number; tokens: ThreadLoadTokens }
  >();
  const member = (threadId: ThreadId) => {
    let current = members.get(threadId);
    if (current === undefined) {
      current = { cpuMs: 0, memoryBytes: 0, usdPerHour: 0, tokens: ZERO_TOKENS };
      members.set(threadId, current);
    }
    return current;
  };
  const cpuMsByThread = new Map<ThreadId, number>();
  const processesByThread = new Map<ThreadId, Array<ProcessLoad>>();
  for (const process of usage.processes) {
    const owner = owners.get(process.pid);
    if (owner === undefined) continue;
    const key = processKey(process);
    const cpuMs = interval?.cpuMsByProcess.get(key) ?? 0;
    cpuMsByThread.set(owner, (cpuMsByThread.get(owner) ?? 0) + cpuMs);
    member(owner).memoryBytes += process.footprintBytes;
    const list = processesByThread.get(owner) ?? [];
    list.push({
      name: process.name.trim() || String(process.pid),
      threadId: owner,
      cpuCores: cores(cpuMs + (previous?.cpuMsByProcess.get(key) ?? 0)),
      memoryBytes: process.footprintBytes,
      rootPpid: rootPpid(process.pid),
    });
    processesByThread.set(owner, list);
  }
  for (const [threadId, cpuMs] of cpuMsByThread) member(threadId).cpuMs += cpuMs;
  for (const [threadId, cpuMs] of previous?.cpuMsByThread ?? []) {
    if (lineages.get(threadId)) member(threadId).cpuMs += cpuMs;
  }
  for (const [threadId, window] of input.spend) {
    if (!lineages.get(threadId)) continue;
    const current = member(threadId);
    current.usdPerHour += window.usd;
    current.tokens = addTokens(current.tokens, window.tokens);
  }

  const families = new Map<ThreadId, Array<MemberLoad>>();
  for (const [threadId, load] of members) {
    const root = familyRoot(threadId, lineages);
    const family = families.get(root) ?? [];
    family.push({
      threadId,
      cpuCores: cores(load.cpuMs),
      memoryBytes: load.memoryBytes,
      usdPerHour: load.usdPerHour,
      tokens: load.tokens,
    });
    families.set(root, family);
  }

  const loads: Array<FamilyLoad> = [];
  for (const [root, family] of families) {
    const total = family.reduce(
      (sum, load) => ({
        cpuCores: sum.cpuCores + load.cpuCores,
        memoryBytes: sum.memoryBytes + load.memoryBytes,
        usdPerHour: sum.usdPerHour + load.usdPerHour,
      }),
      { cpuCores: 0, memoryBytes: 0, usdPerHour: 0 },
    );
    const held = state.published.get(root) ?? [];
    const ratio = (reason: ThreadLoadReason) => (held.includes(reason) ? HOLD_RATIO : 1);
    const over: Record<ThreadLoadReason, boolean> = {
      cpu: total.cpuCores >= THREAD_LOAD_FLOORS.cpuCores * ratio("cpu"),
      memory: total.memoryBytes >= THREAD_LOAD_FLOORS.memoryBytes * ratio("memory"),
      spend: total.usdPerHour >= THREAD_LOAD_FLOORS.usdPerHour * ratio("spend"),
    };
    const reasons = THREAD_LOAD_REASONS.filter((reason) => over[reason]);
    if (reasons.length === 0) continue;
    const own = family.find((load) => load.threadId === root);
    loads.push({
      threadId: root,
      ...total,
      own: {
        cpuCores: own?.cpuCores ?? 0,
        memoryBytes: own?.memoryBytes ?? 0,
        usdPerHour: own?.usdPerHour ?? 0,
      },
      tokens: family.reduce((sum, load) => addTokens(sum, load.tokens), ZERO_TOKENS),
      reasons,
      memberIds: [
        root,
        ...family.flatMap((load) => (load.threadId === root ? [] : [load.threadId])),
      ],
      children: family.filter((load) => load.threadId !== root).toSorted(heaviestFirst),
      processes: family
        .flatMap((load) => processesByThread.get(load.threadId) ?? [])
        .toSorted(heaviestProcessFirst),
    });
  }

  const published = loads.toSorted(heaviestFirst).slice(0, MAX_ENTRIES);
  return {
    state: {
      tracker,
      published: new Map(published.map((family) => [family.threadId, family.reasons])),
      previous:
        interval === null
          ? null
          : {
              elapsedMs: interval.elapsedMs,
              cpuMsByProcess: interval.cpuMsByProcess,
              cpuMsByThread: new Map([...cpuMsByThread].filter(([, cpuMs]) => cpuMs > 0)),
            },
    },
    families: published,
  };
}

const roundUsage = (usage: Usage): ThreadLoadUsage => ({
  cpuCores: Math.round(usage.cpuCores * 10) / 10,
  memoryBytes: Math.round(usage.memoryBytes / MEMORY_STEP_BYTES) * MEMORY_STEP_BYTES,
  usdPerHour: Math.round(usage.usdPerHour * 10) / 10,
});

const isZero = (usage: ThreadLoadUsage) =>
  usage.cpuCores === 0 && usage.memoryBytes === 0 && usage.usdPerHour === 0;

/**
 * `liveThreadIds`: members with a run under way or a provider session open. A process is left
 * running once init adopts it, or when its parent is outside the sample (Linux orphans go to a
 * subreaper) and its thread has no live agent, which also marks a terminal in an idle thread.
 */
export function threadLoadEntries(
  families: ReadonlyArray<FamilyLoad>,
  liveThreadIds: ReadonlySet<ThreadId>,
  /** This server. Its own children, such as a thread's terminal or agent CLI, are never left running. */
  serverPid: number,
): ReadonlyArray<ThreadLoadEntry> {
  return families.map((family) => ({
    threadId: family.threadId,
    ...roundUsage(family),
    own: roundUsage(family.own),
    tokens: family.tokens,
    leftRunning:
      family.processes.length > 0 &&
      !family.memberIds.some((id) => liveThreadIds.has(id)) &&
      !family.processes.some((process) => process.rootPpid === serverPid),
    reasons: family.reasons,
    children: family.children
      .map((child) => ({ threadId: child.threadId, ...roundUsage(child) }))
      .filter((child) => !isZero(child))
      .slice(0, MAX_CHILDREN),
    topProcesses: family.processes
      .map((process) => {
        const rounded = roundUsage({ ...process, usdPerHour: 0 });
        return {
          name: process.name,
          threadId: process.threadId,
          cpuCores: rounded.cpuCores,
          memoryBytes: rounded.memoryBytes,
          // The whole tree under an orphaned process was left behind with it.
          leftRunning:
            process.rootPpid <= 1 ||
            (process.rootPpid !== serverPid && !liveThreadIds.has(process.threadId)),
        };
      })
      .filter((process) => process.cpuCores > 0 || process.memoryBytes > 0)
      .slice(0, MAX_TOP_PROCESSES),
  }));
}

const sameThreads = (left: ThreadLoadSnapshot, right: ThreadLoadSnapshot) =>
  JSON.stringify(left.threads) === JSON.stringify(right.threads);

const make = Effect.gen(function* () {
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadSpend = yield* ThreadSpend.ThreadSpend;
  const state = yield* Ref.make(initialThreadLoadState);
  // Only ids seen in the last sample stay. Unknown ids are asked about again each sample, in one
  // batched lookup, since a thread's row can land after its agent's first process is sampled.
  const lineageCache = yield* Ref.make<Lineages>(new Map());
  // Whether the last sample published any family, so a failed one clears badges instead of
  // freezing them, and a sidecar that never samples publishes nothing at all.
  const showing = yield* Ref.make(false);

  const resolveLineages = Effect.fnUntraced(function* (threadIds: ReadonlySet<ThreadId>) {
    const cache = yield* Ref.get(lineageCache);
    const resolved = new Map<ThreadId, OrchestrationV2AppThreadLineage | null>();
    let pending = [...threadIds];
    for (let depth = 0; pending.length > 0 && depth < MAX_LINEAGE_DEPTH; depth++) {
      const missing = pending.filter((id) => !resolved.has(id) && (cache.get(id) ?? null) === null);
      const fetched =
        missing.length === 0
          ? new Map<ThreadId, OrchestrationV2AppThreadLineage>()
          : yield* projections.getThreadLineages(missing);
      const parents: Array<ThreadId> = [];
      for (const id of pending) {
        if (resolved.has(id)) continue;
        const lineage = cache.get(id) ?? fetched.get(id) ?? null;
        resolved.set(id, lineage);
        if (lineage !== null && !isListedThreadLineage(lineage) && lineage.parentThreadId) {
          parents.push(lineage.parentThreadId);
        }
      }
      pending = parents;
    }
    yield* Ref.set(lineageCache, resolved);
    return resolved;
  });

  // Untraced: it runs every 30 seconds while a client listens; its reads keep their own spans.
  const sampleOnce = Effect.fnUntraced(function* () {
    const usage = yield* nativeTelemetry.threadUsage;
    const spend = yield* threadSpend.lastHour;
    const current = yield* Ref.get(state);
    const threadIds = new Set<ThreadId>([
      ...spend.keys(),
      ...(current.previous?.cpuMsByThread.keys() ?? []),
    ]);
    for (const process of usage.processes) {
      if (process.threadId !== null && isThreadId(process.threadId)) {
        threadIds.add(process.threadId);
      }
    }
    const lineages = yield* resolveLineages(threadIds);
    const measured = measureThreadLoad(current, { usage, lineages, spend });
    yield* Ref.set(state, measured.state);
    const liveThreadIds =
      measured.families.length === 0
        ? new Set<ThreadId>()
        : yield* projections.getThreadsWithLiveAgent(
            measured.families.flatMap((family) => family.memberIds),
          );
    const load: ThreadLoadSnapshot = {
      sampledAt: usage.sampledAtUnixMs,
      intervalMs: SAMPLE_INTERVAL_MS,
      floors: THREAD_LOAD_FLOORS,
      threads: threadLoadEntries(measured.families, liveThreadIds, globalThis.process.pid),
    };
    return { load, baseline: measured.state.previous === null };
  });

  const tick = Effect.gen(function* () {
    const first = yield* sampleOnce();
    const load = first.baseline
      ? yield* Effect.andThen(Effect.sleep(BASELINE_GAP), sampleOnce())
      : first;
    yield* Ref.set(showing, load.load.threads.length > 0);
    return load.load;
  }).pipe(
    // A sidecar without thread usage publishes nothing. One that stops answering clears what was
    // showing rather than leave old numbers up, then publishes again once it can.
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Effect.logDebug("Thread load sample skipped", { reason: error._tag });
        if (!(yield* Ref.getAndSet(showing, false))) return null;
        return {
          sampledAt: yield* Clock.currentTimeMillis,
          intervalMs: SAMPLE_INTERVAL_MS,
          floors: THREAD_LOAD_FLOORS,
          threads: [],
        } satisfies ThreadLoadSnapshot;
      }),
    ),
  );

  const stream = yield* Stream.fromEffectSchedule(
    tick,
    Schedule.spaced(`${SAMPLE_INTERVAL_MS} millis`),
  ).pipe(
    Stream.filter((load): load is ThreadLoadSnapshot => load !== null),
    Stream.changesWith(sameThreads),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );

  return ThreadLoad.of({ stream });
});

export const layer = Layer.effect(ThreadLoad, make);
