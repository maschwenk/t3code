import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderTurnId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadLoadTokens } from "@t3tools/contracts/resourceTelemetry";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as UsageService from "../usage/UsageService.ts";
import type { ListPricer } from "../usage/usagePricing.ts";
import * as ThreadSpendRecorder from "./ThreadSpendRecorder.ts";

/** One thread's own model spend over a trailing window, not rolled up into its parent. */
export interface ThreadSpendWindow {
  /** What these tokens would cost at API prices. */
  readonly usd: number;
  readonly tokens: ThreadLoadTokens;
}

export class ThreadSpend extends Context.Service<
  ThreadSpend,
  {
    /** Each thread's spend over the trailing hour, counted per model request as it happens. */
    readonly lastHour: Effect.Effect<ReadonlyMap<ThreadId, ThreadSpendWindow>>;
  }
>()("t3/resourceTelemetry/ThreadSpend") {}

/** Reports no spend. Replaced by the live layer. */
export const layerEmpty = Layer.succeed(ThreadSpend, {
  lastHour: Effect.succeed(new Map()),
});

const WINDOW_MS = 60 * 60 * 1000;
// A turn that reports nothing for this long was lost.
const OPEN_TURN_RETENTION_MS = 24 * WINDOW_MS;
const WRITE_PRUNE_INTERVAL_MS = 60 * 1000;
const ONE_HOUR_CACHE_MS = 60 * 60 * 1000;
const NO_TOKENS: ThreadLoadTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

/** Priced when read, so records made before the rate table loads are not stuck at $0. */
interface SpendRecord {
  readonly atMs: number;
  readonly tokens: ThreadLoadTokens;
  readonly cacheWrite1h: number;
  readonly driver: string;
  readonly model: string;
  readonly speed: UsageSpeed;
  readonly modelCalls?: number;
}

interface LiveTurn {
  updatedAtMs: number;
  settledAtMs: number | null;
}

interface ThreadState {
  /** Request records by request id; turn records by `turn:<id>`. */
  readonly records: Map<string, SpendRecord>;
  /** Turns whose requests arrived live, kept past the window so a long turn is never counted twice. */
  readonly liveTurns: Map<ProviderTurnId, LiveTurn>;
  prunedAtMs: number;
}

const addTokens = (left: ThreadLoadTokens, right: ThreadLoadTokens): ThreadLoadTokens => ({
  input: left.input + right.input,
  cacheRead: left.cacheRead + right.cacheRead,
  cacheWrite: left.cacheWrite + right.cacheWrite,
  output: left.output + right.output,
});

const largerTokens = (left: ThreadLoadTokens, right: ThreadLoadTokens): ThreadLoadTokens => ({
  input: Math.max(left.input, right.input),
  cacheRead: Math.max(left.cacheRead, right.cacheRead),
  cacheWrite: Math.max(left.cacheWrite, right.cacheWrite),
  output: Math.max(left.output, right.output),
});

const scaleTokens = (tokens: ThreadLoadTokens, fraction: number): ThreadLoadTokens => ({
  input: Math.round(tokens.input * fraction),
  cacheRead: Math.round(tokens.cacheRead * fraction),
  cacheWrite: Math.round(tokens.cacheWrite * fraction),
  output: Math.round(tokens.output * fraction),
});

const tokenCount = (tokens: ThreadLoadTokens) =>
  tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;

function priceTokens(price: ListPricer, input: SpendRecord): number {
  return price({
    driver: input.driver,
    model: input.model,
    totals: {
      uncachedInputTokens: input.tokens.input,
      cachedInputTokens: input.tokens.cacheRead,
      cacheCreationTokens: input.tokens.cacheWrite,
      outputTokens: input.tokens.output,
      reasoningTokens: 0,
    },
    cacheCreation1hTokens: Math.min(input.cacheWrite1h, input.tokens.cacheWrite),
    speed: input.speed,
    ...(input.modelCalls === undefined ? {} : { modelCalls: input.modelCalls }),
  });
}

/**
 * A turn's reported tokens. `otherUsage` (native subagents, compaction) has no cache split, so it
 * takes the split of the turn's own input; its writes are priced at the 5-minute rate.
 */
function turnTokens(usage: TurnTokenUsage): {
  readonly own: ThreadLoadTokens;
  readonly other: ThreadLoadTokens;
} {
  // A local command's counters describe its result, not model work.
  const ownInput = usage.localCommand === true ? 0 : (usage.inputTokens ?? 0);
  const cacheRead = Math.min(ownInput, usage.cachedInputTokens ?? 0);
  const cacheWrite = Math.min(ownInput - cacheRead, usage.cacheCreationTokens ?? 0);
  const own: ThreadLoadTokens = {
    input: ownInput - cacheRead - cacheWrite,
    cacheRead,
    cacheWrite,
    output: usage.localCommand === true ? 0 : (usage.outputTokens ?? 0),
  };
  const other = usage.otherUsage;
  if (other === undefined) return { own, other: NO_TOKENS };
  const readShare = ownInput > 0 ? cacheRead / ownInput : 0;
  const writeShare = ownInput > 0 ? cacheWrite / ownInput : 0;
  // Rounded shares can overshoot the total by a token; uncached input never goes below zero.
  const otherRead = Math.min(other.inputTokens, Math.round(other.inputTokens * readShare));
  const otherWrite = Math.min(
    other.inputTokens - otherRead,
    Math.round(other.inputTokens * writeShare),
  );
  return {
    own,
    other: {
      input: other.inputTokens - otherRead - otherWrite,
      cacheRead: otherRead,
      cacheWrite: otherWrite,
      output: other.outputTokens,
    },
  };
}

/** The share of a turn's span inside the window, so a long turn settling now is not all charged to the last hour. */
function windowShare(turn: OrchestrationV2ProviderTurn, nowMs: number): number {
  const endMs = turn.completedAt === null ? nowMs : DateTime.toEpochMillis(turn.completedAt);
  const startMs = turn.startedAt === null ? endMs : DateTime.toEpochMillis(turn.startedAt);
  const windowStartMs = nowMs - WINDOW_MS;
  if (endMs < windowStartMs) return 0;
  if (endMs <= startMs) return 1;
  return (endMs - Math.max(startMs, windowStartMs)) / (endMs - startMs);
}

const make = Effect.gen(function* () {
  const usage = yield* UsageService.UsageService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const startedAtMs = yield* Clock.currentTimeMillis;
  const threads = new Map<ThreadId, ThreadState>();

  const prune = (threadId: ThreadId, thread: ThreadState, nowMs: number) => {
    const cutoffMs = nowMs - WINDOW_MS;
    for (const [key, record] of thread.records) {
      if (record.atMs < cutoffMs) thread.records.delete(key);
    }
    for (const [turnId, turn] of thread.liveTurns) {
      if (
        (turn.settledAtMs !== null && turn.settledAtMs < cutoffMs) ||
        turn.updatedAtMs < nowMs - OPEN_TURN_RETENTION_MS
      ) {
        thread.liveTurns.delete(turnId);
      }
    }
    thread.prunedAtMs = nowMs;
    if (thread.records.size === 0 && thread.liveTurns.size === 0) threads.delete(threadId);
  };

  // Reads prune; a busy thread nobody reads still sheds expired records once a minute.
  const stateFor = (threadId: ThreadId, nowMs: number): ThreadState => {
    const existing = threads.get(threadId);
    if (existing !== undefined && nowMs - existing.prunedAtMs >= WRITE_PRUNE_INTERVAL_MS) {
      prune(threadId, existing, nowMs);
    }
    const current = threads.get(threadId);
    if (current !== undefined) return current;
    const created: ThreadState = { records: new Map(), liveTurns: new Map(), prunedAtMs: nowMs };
    threads.set(threadId, created);
    return created;
  };

  const addTurnRecord = (input: {
    readonly thread: ThreadState;
    readonly driver: ProviderDriverKind | undefined;
    readonly providerTurn: OrchestrationV2ProviderTurn;
    readonly usage: TurnTokenUsage;
    readonly fallbackModel: string | undefined;
    readonly nowMs: number;
  }) => {
    const key = `turn:${input.providerTurn.id}`;
    if (input.thread.records.has(key)) return;
    const { own, other } = turnTokens(input.usage);
    const share = windowShare(input.providerTurn, input.nowMs);
    const tokens = scaleTokens(addTokens(own, other), share);
    if (tokenCount(tokens) === 0) return;
    // The context snapshot carries the prompt cache lifetime the turn's own requests wrote with.
    const cacheWrite1h =
      (input.providerTurn.tokenUsage?.promptCacheTtlMs ?? 0) >= ONE_HOUR_CACHE_MS
        ? Math.round(own.cacheWrite * share)
        : 0;
    const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const lastPrompt = input.providerTurn.tokenUsage?.inputTokens ?? 0;
    input.thread.records.set(key, {
      atMs:
        input.providerTurn.completedAt === null
          ? input.nowMs
          : DateTime.toEpochMillis(input.providerTurn.completedAt),
      tokens,
      cacheWrite1h,
      driver: input.driver ?? "",
      model:
        input.providerTurn.model ?? input.usage.models?.[0] ?? input.fallbackModel ?? "unknown",
      speed: "standard",
      // Context tiers apply per request; a turn's last prompt stands in for each of its requests.
      ...(lastPrompt > 0 ? { modelCalls: Math.max(1, Math.round(prompt / lastPrompt)) } : {}),
    });
  };

  // Runs for every streamed usage update, so it adds no span of its own.
  const requestUpdated = Effect.fnUntraced(function* (
    update: ThreadSpendRecorder.ModelRequestUpdate,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const thread = stateFor(update.threadId, nowMs);
    const key = `request:${update.requestId}`;
    const previous = thread.records.get(key);
    // Updates restate the request; the larger count of each kind wins.
    const tokens =
      previous === undefined ? update.tokens : largerTokens(previous.tokens, update.tokens);
    const cacheWrite1h = Math.max(previous?.cacheWrite1h ?? 0, update.cacheWrite1h ?? 0);
    const liveTurn = thread.liveTurns.get(update.providerTurnId);
    if (liveTurn === undefined) {
      thread.liveTurns.set(update.providerTurnId, { updatedAtMs: nowMs, settledAtMs: null });
    } else {
      liveTurn.updatedAtMs = nowMs;
    }
    thread.records.set(key, {
      atMs: nowMs,
      tokens,
      cacheWrite1h,
      driver: update.driver,
      model: update.model,
      speed: update.speed ?? "standard",
      modelCalls: 1,
    });
  });

  const turnCompleted = Effect.fn("ThreadSpend.turnCompleted")(function* (
    report: ThreadSpendRecorder.ProviderTurnSpendReport,
  ) {
    const turnUsage = report.providerTurn.turnTokenUsage;
    if (turnUsage === undefined) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const thread = stateFor(report.threadId, nowMs);
    const liveTurn = thread.liveTurns.get(report.providerTurn.id);
    // Its adapter counted the turn as requests, other work included; never count it twice.
    if (liveTurn !== undefined) {
      liveTurn.settledAtMs ??= nowMs;
      return;
    }
    addTurnRecord({
      thread,
      driver: report.driver,
      providerTurn: report.providerTurn,
      usage: turnUsage,
      fallbackModel: report.modelSelection?.model,
      nowMs,
    });
  });

  // Turns that settled before this server started; later ones arrive live.
  const seed = Effect.gen(function* () {
    const until = DateTime.makeUnsafe(startedAtMs);
    const turns = yield* projections.listProviderTurnsCompletedBetween(
      DateTime.makeUnsafe(startedAtMs - WINDOW_MS),
      until,
    );
    for (const { threadId, providerTurn, runModel } of turns) {
      const turnUsage = providerTurn.turnTokenUsage;
      if (turnUsage === undefined) continue;
      addTurnRecord({
        thread: stateFor(threadId, startedAtMs),
        driver: providerTurn.nativeTurnRef?.driver,
        providerTurn,
        usage: turnUsage,
        fallbackModel: runModel ?? undefined,
        nowMs: startedAtMs,
      });
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Thread spend could not read turns from before the restart.", { cause }),
    ),
  );
  // The scan takes seconds on a large database, so startup does not wait for it; the first read does.
  const seeding = yield* Effect.forkScoped(seed);

  const lastHour = Effect.gen(function* () {
    yield* Fiber.join(seeding);
    const nowMs = yield* Clock.currentTimeMillis;
    const price = yield* usage.listPricer;
    const spend = new Map<ThreadId, ThreadSpendWindow>();
    for (const [threadId, thread] of threads) {
      prune(threadId, thread, nowMs);
      if (thread.records.size === 0) continue;
      let usd = 0;
      let tokens = NO_TOKENS;
      for (const record of thread.records.values()) {
        usd += priceTokens(price, record);
        tokens = addTokens(tokens, record.tokens);
      }
      spend.set(threadId, { usd, tokens });
    }
    return spend;
  }).pipe(Effect.withSpan("ThreadSpend.lastHour"));

  return Context.make(ThreadSpend, ThreadSpend.of({ lastHour })).pipe(
    Context.add(ThreadSpendRecorder.ThreadSpendRecorder, { requestUpdated, turnCompleted }),
  );
});

/**
 * Counts spend as providers report it. It also sets `ThreadSpendRecorder`, so provide this one
 * layer value both to the orchestration runtime and to `ThreadSpend` readers; anywhere it is
 * missing, the recorder silently counts nothing.
 */
export const layer: Layer.Layer<
  ThreadSpend,
  never,
  UsageService.UsageService | ProjectionStore.ProjectionStoreV2
> = Layer.effectContext(make);
