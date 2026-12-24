import type { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type {
  ResourceMonitorThreadUsageEvent,
  ResourceMonitorThreadUsageProcess,
  ThreadLoadTokens,
} from "@t3tools/contracts/resourceTelemetry";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import {
  initialThreadLoadState,
  layer as threadLoadLayer,
  measureThreadLoad,
  THREAD_LOAD_FLOORS,
  ThreadLoad,
  threadLoadEntries,
  type ThreadLoadState,
} from "./ThreadLoad.ts";
import * as ThreadSpend from "./ThreadSpend.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const SERVER_PID = 5;
const NO_TOKENS: ThreadLoadTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

const id = (name: string) => ThreadId.make(`thread:${name}`);
const listed = (threadId: ThreadId): OrchestrationV2AppThreadLineage => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: threadId,
});
const child = (
  parent: ThreadId,
  relationship: "fork" | "subagent" = "subagent",
  sideChat?: true,
): OrchestrationV2AppThreadLineage => ({
  parentThreadId: parent,
  relationshipToParent: relationship,
  rootThreadId: parent,
  ...(sideChat ? { sideChat } : {}),
});

const proc = (
  input: Partial<ResourceMonitorThreadUsageProcess> &
    Pick<ResourceMonitorThreadUsageProcess, "pid">,
): ResourceMonitorThreadUsageProcess => ({
  ppid: SERVER_PID,
  startTimeMs: 1_000,
  name: `p${input.pid}`,
  threadId: null,
  cpuTimeMs: 0,
  childCpuTimeMs: 0,
  footprintBytes: 0,
  ...input,
});

const usage = (
  sampledAtUnixMs: number,
  processes: ReadonlyArray<ResourceMonitorThreadUsageProcess>,
): ResourceMonitorThreadUsageEvent => ({
  version: 3,
  type: "threadUsage",
  requestId: "request",
  sampledAtUnixMs,
  collectionDurationMicros: 0,
  scannedProcessCount: processes.length,
  processes,
});

const sample = (
  state: ThreadLoadState,
  input: {
    readonly usage: ResourceMonitorThreadUsageEvent;
    readonly lineages: ReadonlyMap<ThreadId, OrchestrationV2AppThreadLineage>;
    readonly spend?: ReadonlyMap<ThreadId, ThreadSpend.ThreadSpendWindow>;
    readonly live?: ReadonlySet<ThreadId>;
  },
) => {
  const measured = measureThreadLoad(state, {
    usage: input.usage,
    lineages: input.lineages,
    spend: input.spend ?? new Map(),
  });
  return {
    state: measured.state,
    entries: threadLoadEntries(measured.families, input.live ?? new Set(), SERVER_PID),
  };
};

describe("measureThreadLoad", () => {
  it("counts descendants against their nearest known thread and rolls subagents into their row", () => {
    const [root, sub, nested, fork, sideChat, devHost] = [
      id("root"),
      id("sub"),
      id("nested"),
      id("fork"),
      id("side-chat"),
      id("dev-host"),
    ];
    const lineages = new Map([
      [root, listed(root)],
      [sub, child(root)],
      [nested, child(sub)],
      [fork, child(root, "fork")],
      [sideChat, child(root, "fork", true)],
      [devHost, listed(devHost)],
    ]);
    const { entries } = sample(initialThreadLoadState, {
      lineages,
      usage: usage(100_000, [
        proc({ pid: 10, threadId: root, footprintBytes: GiB }),
        proc({ pid: 11, ppid: 10, footprintBytes: GiB }),
        proc({ pid: 20, threadId: sub, footprintBytes: GiB }),
        proc({ pid: 21, ppid: 20, footprintBytes: GiB }),
        proc({ pid: 30, threadId: nested, footprintBytes: GiB }),
        proc({ pid: 40, threadId: fork, footprintBytes: 5 * GiB }),
        proc({ pid: 50, threadId: sideChat, footprintBytes: GiB }),
        // A T3 dev server an agent started, running agents for threads only it knows.
        proc({ pid: 60, threadId: devHost, footprintBytes: GiB }),
        proc({ pid: 61, ppid: 60, threadId: "thread:dev-only", footprintBytes: 3 * GiB }),
        proc({ pid: 62, ppid: 61, footprintBytes: GiB }),
        // Another T3 server's agent and its child, and a value that is no thread id.
        proc({ pid: 70, threadId: "thread:elsewhere", footprintBytes: 9 * GiB }),
        proc({ pid: 71, ppid: 70, footprintBytes: 9 * GiB }),
        proc({ pid: 80, ppid: 999, threadId: " ", footprintBytes: 9 * GiB }),
      ]),
    });

    assert.deepEqual(
      entries.map((entry) => ({
        threadId: entry.threadId,
        memoryBytes: entry.memoryBytes,
        own: entry.own.memoryBytes,
        children: entry.children.map((member) => [member.threadId, member.memoryBytes]),
        processes: entry.topProcesses.map((process) => [process.name, process.threadId]),
      })),
      [
        {
          threadId: root,
          memoryBytes: 6100 * MiB,
          own: 2000 * MiB,
          children: [
            [sub, 2000 * MiB],
            [nested, 1000 * MiB],
            [sideChat, 1000 * MiB],
          ],
          processes: [
            ["p10", root],
            ["p11", root],
            ["p20", sub],
          ],
        },
        {
          threadId: devHost,
          memoryBytes: 5100 * MiB,
          own: 5100 * MiB,
          children: [],
          processes: [
            ["p61", devHost],
            ["p60", devHost],
            ["p62", devHost],
          ],
        },
        // A fork has its own row.
        {
          threadId: fork,
          memoryBytes: 5100 * MiB,
          own: 5100 * MiB,
          children: [],
          processes: [["p40", fork]],
        },
      ],
    );
  });

  it("averages CPU over the last two samples without counting a reaped child twice", () => {
    const root = id("cpu");
    const lineages = new Map([[root, listed(root)]]);
    const parent = { pid: 100, threadId: root, footprintBytes: 5 * GiB };
    const reapedChild = { pid: 101, ppid: 100, startTimeMs: 50_000 };
    const lateChild = { pid: 102, ppid: 100, startTimeMs: 140_000 };
    const adopted = { pid: 103, ppid: 100, startTimeMs: 1_000 };
    const steps = [
      // Baseline: nothing to compare against yet.
      usage(100_000, [proc(parent), proc({ ...reapedChild, cpuTimeMs: 10_000 })]),
      // 3 s of the parent and 30 s of the child in 30 s.
      usage(130_000, [
        proc({ ...parent, cpuTimeMs: 3_000 }),
        proc({ ...reapedChild, cpuTimeMs: 40_000 }),
      ]),
      // The child used 15 s more and was reaped: the parent's reaped time grew by its 55 s total.
      // A child started since counts from zero; one first seen but older is only a baseline.
      usage(160_000, [
        proc({ ...parent, cpuTimeMs: 3_000, childCpuTimeMs: 55_000 }),
        proc({ ...lateChild, cpuTimeMs: 6_000 }),
        proc({ ...adopted, cpuTimeMs: 500_000 }),
      ]),
      // The late child exited but is not reaped yet.
      usage(190_000, [
        proc({ ...parent, cpuTimeMs: 3_000, childCpuTimeMs: 55_000 }),
        proc({ ...adopted, cpuTimeMs: 509_000 }),
      ]),
      usage(220_000, [
        proc({ ...parent, cpuTimeMs: 3_000, childCpuTimeMs: 61_000 }),
        proc({ ...adopted, cpuTimeMs: 542_000 }),
      ]),
      // Too long after the last one to call it the last minute: a new baseline.
      usage(420_000, [
        proc({ ...parent, cpuTimeMs: 3_000, childCpuTimeMs: 61_000 }),
        proc({ ...adopted, cpuTimeMs: 600_000 }),
      ]),
      // The parent exec'd, which on macOS clears its reaped-child time: 5 s is new, not -56 s.
      usage(450_000, [
        proc({ ...parent, cpuTimeMs: 4_000, childCpuTimeMs: 5_000 }),
        proc({ ...adopted, cpuTimeMs: 624_000 }),
      ]),
    ];
    let state = initialThreadLoadState;
    const cores: Array<number | undefined> = [];
    for (const step of steps) {
      const next = sample(state, { usage: step, lineages });
      state = next.state;
      cores.push(next.entries[0]?.cpuCores);
    }
    assert.deepEqual(cores, [0, 1.1, 0.9, 0.5, 0.7, 0, 1]);
  });

  it("publishes only families over a floor, heaviest first, at most ten", () => {
    const memoryThreads = Array.from({ length: 12 }, (_, index) => id(`memory-${index}`));
    const [spender, under] = [id("spender"), id("under")];
    const lineages = new Map(
      [...memoryThreads, spender, under].map((threadId) => [threadId, listed(threadId)]),
    );
    const { entries } = sample(initialThreadLoadState, {
      lineages,
      usage: usage(100_000, [
        ...memoryThreads.map((threadId, index) =>
          proc({ pid: 10 + index, threadId, footprintBytes: 4 * GiB + index * 100 * MiB }),
        ),
        proc({ pid: 99, threadId: under, footprintBytes: 4 * GiB - 1 }),
      ]),
      spend: new Map([
        [spender, { usd: 18.6, tokens: NO_TOKENS }],
        [under, { usd: THREAD_LOAD_FLOORS.usdPerHour - 0.01, tokens: NO_TOKENS }],
      ]),
    });
    const memory = (index: number) => `${memoryThreads[index]} memory`;
    assert.deepEqual(
      entries.map((entry) => `${entry.threadId} ${entry.reasons.join(",")}`),
      [memory(11), memory(10), `${spender} spend`, ...[9, 8, 7, 6, 5, 4, 3].map(memory)],
    );
  });

  it("holds a published family down to 80% of the floors it was over, and only those", () => {
    const thread = id("hovering");
    const lineages = new Map([[thread, listed(thread)]]);
    const at = (sampledAt: number, footprintBytes: number) =>
      usage(sampledAt, [proc({ pid: 10, threadId: thread, footprintBytes })]);
    const published = (
      state: ThreadLoadState,
      sampledAt: number,
      footprintBytes: number,
      usd = 0,
    ) =>
      sample(state, {
        lineages,
        usage: at(sampledAt, footprintBytes),
        spend: new Map([[thread, { usd, tokens: NO_TOKENS }]]),
      });

    const under = published(initialThreadLoadState, 100_000, 3.5 * GiB);
    assert.deepEqual(under.entries, []);
    const over = published(under.state, 130_000, 4 * GiB);
    assert.deepEqual(
      over.entries.map((entry) => entry.reasons),
      [["memory"]],
    );
    // Spend at 90% of its floor was never over it, so the hold does not flag it.
    const dipped = published(over.state, 160_000, 3.5 * GiB, 0.9 * THREAD_LOAD_FLOORS.usdPerHour);
    assert.deepEqual(
      dipped.entries.map((entry) => entry.reasons),
      [["memory"]],
    );
    const calm = published(dipped.state, 190_000, 3 * GiB);
    assert.deepEqual(calm.entries, []);
    assert.deepEqual(published(calm.state, 220_000, 3.5 * GiB).entries, []);
  });

  it("rounds a family for the wire and keeps its five heaviest children and three processes", () => {
    const root = id("family");
    const children = Array.from({ length: 7 }, (_, index) => id(`family-child-${index + 1}`));
    const lineages = new Map([
      [root, listed(root)],
      ...children.map((threadId) => [threadId, child(root)] as const),
    ]);
    const { entries } = sample(initialThreadLoadState, {
      lineages,
      live: new Set([root]),
      usage: usage(100_000, [
        proc({ pid: 500, threadId: root, footprintBytes: GiB }),
        ...children
          .slice(0, 6)
          .map((threadId, index) =>
            proc({ pid: 501 + index, threadId, footprintBytes: GiB + (index + 1) * 100 * MiB }),
          ),
      ]),
      spend: new Map([
        [root, { usd: 3.04, tokens: { input: 100, cacheRead: 1_000, cacheWrite: 10, output: 50 } }],
        // Too little to show, but its tokens still count.
        [children[6]!, { usd: 0.04, tokens: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 } }],
      ]),
    });
    assert.deepEqual(entries, [
      {
        threadId: root,
        cpuCores: 0,
        memoryBytes: 9300 * MiB,
        usdPerHour: 3.1,
        own: { cpuCores: 0, memoryBytes: 1000 * MiB, usdPerHour: 3 },
        tokens: { input: 101, cacheRead: 1_002, cacheWrite: 13, output: 54 },
        leftRunning: false,
        reasons: ["memory"],
        children: [6, 5, 4, 3, 2].map((ordinal) => ({
          threadId: children[ordinal - 1]!,
          cpuCores: 0,
          memoryBytes: (1000 + ordinal * 100) * MiB,
          usdPerHour: 0,
        })),
        topProcesses: [6, 5, 4].map((ordinal) => ({
          name: `p${500 + ordinal}`,
          threadId: children[ordinal - 1]!,
          cpuCores: 0,
          memoryBytes: (1000 + ordinal * 100) * MiB,
          // Started by this server, so still attached.
          leftRunning: false,
        })),
      },
    ]);
  });

  it("marks what is left running once no agent in the family works", () => {
    const [working, idle, idleChild] = [id("working"), id("idle"), id("idle-child")];
    const lineages = new Map([
      [working, listed(working)],
      [idle, listed(idle)],
      [idleChild, child(idle)],
    ]);
    const step = usage(100_000, [
      proc({ pid: 200, threadId: working, footprintBytes: 5 * GiB }),
      // Adopted by init after the shell that started it exited.
      proc({ pid: 201, ppid: 1, threadId: working, footprintBytes: 2 * GiB }),
      proc({ pid: 202, ppid: 200, footprintBytes: 1 * GiB }),
      // Its agent is gone; on Linux a subreaper outside the sample adopts it.
      proc({ pid: 300, ppid: 4_000, threadId: idleChild, footprintBytes: 5 * GiB }),
      proc({ pid: 301, ppid: 300, footprintBytes: 2 * GiB }),
    ]);
    const flags = (live: ReadonlySet<ThreadId>) =>
      sample(initialThreadLoadState, { usage: step, lineages, live }).entries.map((entry) => ({
        threadId: entry.threadId,
        leftRunning: entry.leftRunning,
        processes: entry.topProcesses.map((process) => [process.name, process.leftRunning]),
      }));

    assert.deepEqual(flags(new Set([working])), [
      {
        threadId: working,
        leftRunning: false,
        processes: [
          ["p200", false],
          ["p201", true],
          ["p202", false],
        ],
      },
      {
        threadId: idle,
        leftRunning: true,
        // A child of a left-behind process was left behind with it.
        processes: [
          ["p300", true],
          ["p301", true],
        ],
      },
    ]);
    // A working subagent keeps its family's processes in use.
    assert.deepEqual(flags(new Set([working, idleChild]))[1], {
      threadId: idle,
      leftRunning: false,
      processes: [
        ["p300", false],
        ["p301", false],
      ],
    });
  });

  it("never marks a process this server started, such as a thread's terminal, as left running", () => {
    const thread = id("terminal-only");
    const { entries } = sample(initialThreadLoadState, {
      lineages: new Map([[thread, listed(thread)]]),
      usage: usage(100_000, [
        proc({ pid: 400, ppid: SERVER_PID, threadId: thread, footprintBytes: 5 * GiB }),
        proc({ pid: 401, ppid: 400, footprintBytes: GiB }),
      ]),
    });
    assert.deepEqual(
      entries.map((entry) => [
        entry.leftRunning,
        entry.topProcesses.map((process) => process.leftRunning),
      ]),
      [[false, [false, false]]],
    );
  });
});

describe("ThreadLoad", () => {
  const root = id("service");
  const layerWith = (
    threadUsage?: NativeTelemetryClient.NativeTelemetryClient["Service"]["threadUsage"],
  ) =>
    threadLoadLayer.pipe(
      Layer.provide(
        NativeTelemetryClient.layerTest(threadUsage === undefined ? {} : { threadUsage }),
      ),
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadLineages: (threadIds) =>
            Effect.succeed(
              new Map(
                threadIds.flatMap((threadId) =>
                  threadId === root ? [[threadId, listed(threadId)] as const] : [],
                ),
              ),
            ),
          getThreadsWithLiveAgent: () => Effect.succeed(new Set([root])),
        }),
      ),
      Layer.provide(ThreadSpend.layerEmpty),
    );

  it.effect("publishes a family's load only when its rounded values change", () => {
    const footprints = [5 * GiB, 5 * GiB, 5 * GiB + 10 * MiB, 6 * GiB];
    const times = [0, 5_000, 35_000, 65_000];
    let calls = 0;
    const threadUsage = Effect.sync(() => {
      const index = Math.min(calls++, footprints.length - 1);
      return usage(times[index]!, [
        proc({ pid: 10, threadId: root, footprintBytes: footprints[index]! }),
      ]);
    });
    return Effect.gen(function* () {
      const threadLoad = yield* ThreadLoad;
      const published = yield* Stream.take(threadLoad.stream, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("65 seconds");
      const loads = yield* Fiber.join(published);
      assert.deepEqual(
        loads.map((load) => [load.sampledAt, load.threads.map((entry) => entry.memoryBytes)]),
        [
          [5_000, [5100 * MiB]],
          [65_000, [6100 * MiB]],
        ],
      );
      assert.strictEqual(calls, 4);
    }).pipe(Effect.provide(layerWith(threadUsage)));
  });

  it.effect("publishes nothing from a sidecar that cannot sample threads", () =>
    Effect.gen(function* () {
      const threadLoad = yield* ThreadLoad;
      const published = yield* Stream.take(threadLoad.stream, 1).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("95 seconds");
      assert.isUndefined(published.pollUnsafe());
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("clears what it showed when the sidecar stops answering", () => {
    let calls = 0;
    const threadUsage = Effect.suspend(() => {
      const index = calls++;
      return index < 2
        ? Effect.succeed(
            usage(index * 5_000, [proc({ pid: 10, threadId: root, footprintBytes: 5 * GiB })]),
          )
        : Effect.fail(new NativeTelemetryClient.NativeTelemetryExited({ exitCode: 1 }));
    });
    return Effect.gen(function* () {
      const threadLoad = yield* ThreadLoad;
      const published = yield* Stream.take(threadLoad.stream, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("35 seconds");
      const loads = yield* Fiber.join(published);
      assert.deepEqual(
        loads.map((load) => load.threads.length),
        [1, 0],
      );
    }).pipe(Effect.provide(layerWith(threadUsage)));
  });
});
