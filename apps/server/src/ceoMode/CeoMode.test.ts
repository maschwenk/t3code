import {
  CEO_QUESTION_UNREAD_REASON,
  type CeoActInput,
  type CeoBriefContent,
  type CeoBriefOption,
  ceoCardId,
  type CeoFactoryActInput,
  type CeoFactoryCard,
  type CeoFleetStats,
  type CeoLine,
  ceoLineCards,
  type FactoryAskId,
  type FactoryProjectId,
  type FactoryTaskId,
  type CeoStreamItem,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2UserInputQuestion,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  type ServerSettings as Settings,
  ThreadId,
  type ThreadPullRequestLink,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { createModelSelection } from "@t3tools/shared/model";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { Factory } from "../factory/Factory.ts";
import * as FactoryLive from "../factory/FactoryLive.ts";
import * as FactoryStore from "../factory/FactoryStore.ts";
import * as NextStepOffers from "../persistence/NextStepOffers.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BriefWriter from "./BriefWriter.ts";
import * as CeoMode from "./CeoMode.ts";
import { ceoBriefKey } from "./ceoLine.ts";
import * as CeoStore from "./CeoStore.ts";
import * as CeoThreadSource from "./CeoThreadSource.ts";
import { HOME_PROJECT, minutesAgo, NOW_MS, runningShell, threadShell } from "./testkit.ts";

const MINUTE = 60_000;
const FACTORY_WORKER = createModelSelection(
  ProviderInstanceId.make("gateway"),
  "deepseek-v4.1-flash",
);

interface Sent {
  readonly command: OrchestrationV2Command;
  readonly source: "web" | "mobile";
}

/** The threads CTO mode reads, what it sent into them, and the briefs it asked for. */
class World extends Context.Service<
  World,
  {
    readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
    readonly sent: Array<Sent>;
    readonly briefRequests: Array<BriefWriter.BriefRequest>;
    /** Each brief request as its write starts, for a test to wait on. */
    readonly requests: Queue.Queue<BriefWriter.BriefRequest>;
    /** Threads whose brief write was cancelled, in order. */
    readonly cancelled: Array<ThreadId>;
    /** Command types the orchestrator turns down from now on. */
    readonly rejects: Set<OrchestrationV2Command["type"]>;
    readonly changes: Queue.Queue<CeoThreadSource.CeoThreadChange>;
    /** Replaces a thread's shell and tells CTO mode, as the orchestrator's events do. */
    readonly update: (shell: OrchestrationV2ThreadShell) => Effect.Effect<void>;
  }
>()("t3/ceoMode/CeoMode.test/World") {}

const NOT_ASKED: CeoThreadSource.CeoRequestView = {
  pending: false,
  answer: "none",
  item: null,
  questions: null,
};

/** The fake world, and the thread source CTO mode reads it through. */
const layerWorld = (
  initial: ReadonlyArray<OrchestrationV2ThreadShell>,
  replies: ReadonlyMap<string, string>,
  asked: ReadonlyMap<RuntimeRequestId, CeoThreadSource.CeoRequestView>,
  sendDelay: Parameters<typeof Effect.sleep>[0] | undefined,
  fullRead: Deferred.Deferred<void> | undefined,
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<CeoThreadSource.CeoThreadChange>();
      const requests = yield* Queue.unbounded<BriefWriter.BriefRequest>();
      const shells = new Map(initial.map((shell) => [shell.id, shell] as const));
      const runs = new Map<ThreadId, Array<CeoThreadSource.CeoRunSummary>>();
      const recordRun = (shell: OrchestrationV2ThreadShell) => {
        if (shell.latestRunId === null) return;
        const history = runs.get(shell.id) ?? [];
        const status =
          shell.status === "running" || shell.status === "waiting"
            ? shell.status
            : ("completed" as const);
        runs.set(
          shell.id,
          history.some((run) => run.id === shell.latestRunId)
            ? history.map((run) => (run.id === shell.latestRunId ? { ...run, status } : run))
            : [
                ...history,
                {
                  id: shell.latestRunId,
                  ordinal: history.length + 1,
                  status,
                  startedAt: shell.latestRunStartedAt ?? null,
                },
              ],
        );
      };
      for (const shell of initial) recordRun(shell);
      const update = (shell: OrchestrationV2ThreadShell) =>
        Effect.sync(() => {
          shells.set(shell.id, shell);
          recordRun(shell);
        }).pipe(
          Effect.andThen(Queue.offer(changes, { kind: "thread", threadId: shell.id })),
          Effect.asVoid,
        );
      const world = World.of({
        shells,
        sent: [],
        briefRequests: [],
        requests,
        cancelled: [],
        rejects: new Set(),
        changes,
        update,
      });

      // What the orchestrator does with each command CTO mode sends.
      const apply = (command: OrchestrationV2Command): Effect.Effect<void> => {
        if (
          command.type !== "message.dispatch" &&
          command.type !== "thread.settle" &&
          command.type !== "thread.snooze"
        ) {
          return Effect.void;
        }
        const shell = shells.get(command.threadId);
        if (shell === undefined) return Effect.void;
        switch (command.type) {
          case "message.dispatch":
            return update(runningShell(shell, `${shell.latestRunId}:next`));
          case "thread.settle":
            return update({
              ...shell,
              settledOverride: "settled",
              settledAt: DateTime.makeUnsafe(NOW_MS),
              settlementSource: "user",
            });
          case "thread.snooze":
            return update({ ...shell, snoozedUntil: DateTime.makeUnsafe(command.snoozedUntil) });
        }
      };

      const send = Effect.fn("World.send")(function* (
        command: OrchestrationV2Command,
        from: "web" | "mobile",
      ) {
        const nowMs = yield* Clock.currentTimeMillis;
        // Like the orchestrator, it takes only a snooze that ends in the future.
        const pastSnooze =
          command.type === "thread.snooze" &&
          DateTime.toEpochMillis(DateTime.makeUnsafe(command.snoozedUntil)) <= nowMs;
        if (pastSnooze || world.rejects.has(command.type)) {
          return yield* new CeoThreadSource.CeoCommandSendError({
            commandType: command.type,
            cause: "the orchestrator turned it down",
          });
        }
        world.sent.push({ command, source: from });
        yield* apply(command);
        // A slow orchestrator: the command's events reach CTO mode before the send returns.
        if (sendDelay !== undefined) yield* Effect.sleep(sendDelay);
        return "sent" as const;
      });

      const source = CeoThreadSource.CeoThreadSource.of({
        shells: (threadIds) => {
          const read = Effect.sync(() =>
            threadIds === undefined
              ? [...shells.values()]
              : threadIds.flatMap((threadId) => {
                  const shell = shells.get(threadId);
                  return shell === undefined ? [] : [shell];
                }),
          );
          // A slow read of every thread, such as the first one after the server starts.
          return threadIds === undefined && fullRead !== undefined
            ? Deferred.await(fullRead).pipe(Effect.andThen(read))
            : read;
        },
        changes: Stream.fromQueue(changes),
        runs: (threadId) => Effect.sync(() => runs.get(threadId) ?? []),
        request: (_threadId, requestId) => Effect.sync(() => asked.get(requestId) ?? NOT_ASKED),
        lastReply: (threadId) => Effect.sync(() => replies.get(threadId)),
        send,
        limits: Effect.succeed({ providers: [], limitSources: [] }),
      });
      return Context.make(World, world).pipe(Context.add(CeoThreadSource.CeoThreadSource, source));
    }),
  );

const ship: CeoBriefOption = {
  label: "Ship it",
  messageToThread: "ship it",
  after: "keep",
  snoozeUntil: null,
  outsideEffect: null,
};
const notNow: CeoBriefOption = {
  label: "Not now",
  messageToThread: null,
  after: "keep",
  snoozeUntil: null,
  outsideEffect: null,
};

const leaveSettled: CeoBriefOption = {
  label: "Leave it settled",
  messageToThread: null,
  after: "settle",
  snoozeUntil: null,
  outsideEffect: null,
};

/**
 * Two options; five for "Thread chatty", one more than a card allows; for the "late-" threads,
 * options whose snooze time passed before the tap; for "Thread busy", a message and a snooze.
 */
function optionsFor(title: string): Array<CeoBriefOption> {
  if (title === "Thread chatty") return [ship, notNow, ship, notNow, ship];
  if (title === "Thread kept") return [leaveSettled, ship];
  if (title.startsWith("Thread late-")) {
    const passed = DateTime.formatIso(minutesAgo(10));
    return [
      {
        label: "Merge, check at 2",
        messageToThread: "merge it",
        after: "snooze",
        snoozeUntil: passed,
        outsideEffect: null,
      },
      {
        label: "Check at 2",
        messageToThread: null,
        after: "snooze",
        snoozeUntil: passed,
        outsideEffect: null,
      },
    ];
  }
  if (title === "Thread busy") {
    return [
      {
        label: "Merge, check tomorrow",
        messageToThread: "merge it",
        after: "snooze",
        snoozeUntil: DateTime.formatIso(minutesAgo(-24 * 60)),
        outsideEffect: null,
      },
    ];
  }
  return [ship, notNow];
}

function briefFor(request: BriefWriter.BriefRequest): CeoBriefContent {
  return {
    verdict: "decide",
    confidence: "high",
    headline: `${request.thread.title} is ready to ship.`,
    needs: "Pick the next step.",
    pendingQuestion: null,
    options: optionsFor(request.thread.title),
    recommended: 0,
    spokenText: `${request.thread.title} is ready to ship.`,
    snoozeUntil: null,
    wakeReason: null,
    looseEnds: [],
    factsDigest: "",
    unverified: [],
  };
}

/**
 * A writer that answers at once, or once the thread's gate opens. It notes a cancelled write. Its
 * first `failures` writes fail outright. Its first `fallbacks` answers are the quick summary
 * standing in, as the agent writer's are when it fails, and `lasting` when the failure won't pass
 * by itself.
 */
const layerWriter = (
  gateFor: (threadId: ThreadId) => Deferred.Deferred<void> | undefined,
  answers: {
    readonly failures?: number | undefined;
    readonly fallbacks?: number | undefined;
    readonly lasting?: boolean | undefined;
  },
) =>
  Layer.effect(
    BriefWriter.BriefWriter,
    Effect.gen(function* () {
      const world = yield* World;
      return BriefWriter.BriefWriter.of({
        write: (request) => {
          const gate = gateFor(request.thread.id);
          return Effect.sync(() => world.briefRequests.push(request)).pipe(
            Effect.andThen(Queue.offer(world.requests, request)),
            Effect.andThen(gate === undefined ? Effect.void : Deferred.await(gate)),
            Effect.onInterrupt(() => Effect.sync(() => world.cancelled.push(request.thread.id))),
            // Counted once this request is recorded, so each write gets its own answer.
            Effect.andThen(
              Effect.suspend(
                (): Effect.Effect<BriefWriter.WrittenBrief, BriefWriter.BriefWriteError> => {
                  const count = world.briefRequests.length;
                  if (count <= (answers.failures ?? 0)) {
                    return Effect.fail(
                      new BriefWriter.BriefWriteError({
                        threadId: request.thread.id,
                        cause: new Error("The writer broke."),
                      }),
                    );
                  }
                  return Effect.succeed({
                    content: briefFor(request),
                    writerKind: "test",
                    modelSelection: request.modelSelection,
                    ...(count <= (answers.fallbacks ?? 0)
                      ? {
                          fallback: { reason: "timed_out" as const },
                          ...(answers.lasting === true ? { lasting: true as const } : {}),
                        }
                      : {}),
                  });
                },
              ),
            ),
          );
        },
      });
    }),
  );

/** Stops CTO mode at its next settings read, partway through whatever it was doing. */
class SettingsHold extends Context.Service<
  SettingsHold,
  {
    /** Holds every settings read until `release`; `reached` waits for the first one held. */
    readonly start: Effect.Effect<{
      readonly reached: Effect.Effect<void>;
      readonly release: Effect.Effect<void>;
    }>;
  }
>()("t3/ceoMode/CeoMode.test/SettingsHold") {}

/** Test settings whose changes reach CTO mode, as the real service's do. */
const layerSettings = (overrides: Parameters<typeof ServerSettings.layerTest>[0]) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<Settings>();
      let held: {
        readonly reached: Deferred.Deferred<void>;
        readonly release: Deferred.Deferred<void>;
      } | null = null;
      const service = ServerSettings.ServerSettingsService.of({
        ...base,
        getSettings: Effect.suspend(() => {
          const hold = held;
          return hold === null
            ? base.getSettings
            : Deferred.succeed(hold.reached, undefined).pipe(
                Effect.andThen(Deferred.await(hold.release)),
                Effect.andThen(base.getSettings),
              );
        }),
        updateSettings: (patch) =>
          base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        streamChanges: Stream.fromPubSub(changes),
      });
      const hold = SettingsHold.of({
        start: Effect.gen(function* () {
          const next = {
            reached: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          held = next;
          return {
            reached: Deferred.await(next.reached),
            release: Effect.sync(() => {
              held = null;
            }).pipe(Effect.andThen(Deferred.succeed(next.release, undefined)), Effect.asVoid),
          };
        }),
      });
      return Context.make(ServerSettings.ServerSettingsService, service).pipe(
        Context.add(SettingsHold, hold),
      );
    }),
  ).pipe(Layer.provide(ServerSettings.layerTest(overrides)));

function layerCeoMode(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  options: {
    readonly replies?: ReadonlyMap<string, string>;
    /** What each open request shows, by request id. */
    readonly asked?: ReadonlyMap<RuntimeRequestId, CeoThreadSource.CeoRequestView>;
    readonly enabled?: boolean;
    readonly readAheadDepth?: number;
    /** Every brief write waits for this gate. */
    readonly gate?: Deferred.Deferred<void>;
    /** A thread's brief write waits for its own gate. */
    readonly gates?: ReadonlyMap<string, Deferred.Deferred<void>>;
    /** How long each command takes the orchestrator after its events go out. */
    readonly sendDelay?: Parameters<typeof Effect.sleep>[0];
    /** Every read of all the threads waits for this gate. */
    readonly fullRead?: Deferred.Deferred<void>;
    /** How many of the first brief writes fail outright. */
    readonly failures?: number;
    /** How many of the first brief writes fall back to the quick summary. */
    readonly fallbacks?: number;
    /** Those fallbacks are for a failure that won't pass by itself. */
    readonly lastingFallbacks?: boolean;
    /** The model that writes briefs, instead of the default one. */
    readonly briefModel?: ModelSelection;
    /** The agent factory's Labs switch; off unless a test turns it on. */
    readonly factory?: boolean;
  } = {},
) {
  return CeoMode.layer.pipe(
    Layer.provide(
      layerWriter((threadId) => options.gates?.get(threadId) ?? options.gate, {
        failures: options.failures,
        fallbacks: options.fallbacks,
        lasting: options.lastingFallbacks,
      }),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        CeoStore.layer,
        NextStepOffers.layer,
        layerWorld(
          threads,
          options.replies ?? new Map(),
          options.asked ?? new Map(),
          options.sendDelay,
          options.fullRead,
        ),
        FactoryLive.layer.pipe(
          Layer.provide(FactoryStore.layer),
          Layer.provide(NodeCrypto.layerSecureRandom),
        ),
      ),
    ),
    Layer.provideMerge(
      layerSettings({
        ceoModeEnabled: options.enabled ?? true,
        ceoReadAheadDepth: options.readAheadDepth ?? 2,
        factory: { enabled: options.factory ?? false, workerModel: FACTORY_WORKER },
        ...(options.briefModel === undefined ? {} : { ceoBriefModelSelection: options.briefModel }),
      }),
    ),
    Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
}

/** Runs `test` against CTO mode started at `NOW_MS` with these threads. */
const withCeoMode = <A, E>(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  test: Effect.Effect<
    A,
    E,
    | CeoMode.CeoMode
    | World
    | Factory
    | CeoStore.CeoStore
    | NextStepOffers.NextStepOfferLog
    | ServerSettings.ServerSettingsService
    | SettingsHold
    | Scope.Scope
  >,
  options?: Parameters<typeof layerCeoMode>[1],
) =>
  TestClock.setTime(NOW_MS).pipe(
    Effect.andThen(test.pipe(Effect.scoped, Effect.provide(layerCeoMode(threads, options)))),
  );

const lines = (ceo: CeoMode.CeoMode["Service"]) =>
  ceo.subscribe.pipe(
    Stream.filter(
      (item): item is Extract<CeoStreamItem, { readonly kind: "line" }> => item.kind === "line",
    ),
    Stream.map((item) => item.line),
  );

/** The line once it meets `ready`, waiting for CTO mode to get there. */
const lineWhere = (ceo: CeoMode.CeoMode["Service"], ready: (line: CeoLine) => boolean) =>
  lines(ceo).pipe(Stream.filter(ready), Stream.runHead, Effect.map(Option.getOrThrow));

const fleetWhere = (ceo: CeoMode.CeoMode["Service"], ready: (fleet: CeoFleetStats) => boolean) =>
  ceo.subscribe.pipe(
    Stream.filter(
      (item): item is Extract<CeoStreamItem, { readonly kind: "fleet" }> => item.kind === "fleet",
    ),
    Stream.map((item) => item.fleet),
    Stream.filter(ready),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

/** Keeps CTO mode open, as a client showing it does. */
const open = (ceo: CeoMode.CeoMode["Service"]) =>
  ceo.subscribe.pipe(Stream.runDrain, Effect.forkScoped);

/** Lets CTO mode take in thread changes, which it reads in short batches. */
const deliverChanges = Effect.gen(function* () {
  for (let round = 0; round < 4; round++) {
    yield* Effect.yieldNow;
    yield* TestClock.adjust("300 millis");
  }
});

const briefsReady = (count: number) => (line: CeoLine) =>
  line.cards.filter((card) => card.brief.status === "ready").length === count;

const tap = (
  line: CeoLine,
  index: number,
  action: CeoActInput["action"],
  clientActionId: string,
): CeoActInput => {
  const card = line.cards[index];
  if (card === undefined) throw new Error(`no card ${index}`);
  return {
    threadId: card.threadId,
    briefKey: card.briefKey,
    action,
    via: "tap",
    source: "mobile",
    clientActionId,
  };
};

const finished = (id: string, hours: number) =>
  threadShell(id, {
    latestRunCompletedAt: minutesAgo(hours * 60),
    updatedAt: minutesAgo(hours * 60),
  });

const ASKED = RuntimeRequestId.make("request:asking");

/** A thread whose run waits on the user's answer to a question with two choices. */
const asking = threadShell("asking", {
  status: "waiting",
  activityRunStatus: "waiting",
  activeRunId: RunId.make("run:asking"),
  latestRunCompletedAt: null,
  pendingRuntimeRequest: { id: ASKED, kind: "user_input", createdAt: minutesAgo(5) },
});

/** A thread waiting on a request whose question CTO mode can't read. */
const opaque = threadShell("opaque", {
  status: "waiting",
  activityRunStatus: "waiting",
  activeRunId: RunId.make("run:opaque"),
  latestRunCompletedAt: null,
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("request:opaque"),
    kind: "user_input",
    createdAt: minutesAgo(10),
  },
});

const whichDatabase: OrchestrationV2UserInputQuestion = {
  id: "q1",
  header: "Database",
  question: "Which database should the migration run on?",
  options: [
    { label: "Staging", description: "The shared staging database" },
    { label: "Production", description: "The live database" },
  ],
};

/** The question as the thread source reads it: pending, while the run waits for the answer. */
const askedView: CeoThreadSource.CeoRequestView = {
  pending: true,
  answer: "live",
  item: {
    id: TurnItemId.make("item:asking"),
    threadId: asking.id,
    runId: asking.latestRunId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    status: "waiting",
    title: null,
    startedAt: minutesAgo(5),
    completedAt: null,
    updatedAt: minutesAgo(5),
    type: "user_input_request",
    requestId: ASKED,
    questions: [whichDatabase],
  },
  questions: [whichDatabase],
};

/** What CTO mode sent into one thread. */
const sentTo = (world: World["Service"], threadId: string) =>
  world.sent.flatMap(({ command }) =>
    "threadId" in command && command.threadId === threadId ? [command] : [],
  );

/** A pull request the agent opened, as its last sync saw it; null before the first sync. */
const pullRequest = (state: "open" | "merged" | null): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/app",
  number: 12,
  url: "https://github.com/acme/app/pull/12",
  source: "agent",
  linkedAt: "2026-12-10T12:00:00.000Z",
  snapshot:
    state === null
      ? null
      : {
          state,
          title: "Fix the retry",
          headBranch: "fix-retry",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-12-10T14:00:00.000Z",
        },
  stack: null,
});

/** A thread an agent settled two hours ago, with its pull request in the given state. */
const settledWithPullRequest = (state: "open" | "merged" | null) =>
  threadShell("pr", {
    settledOverride: "settled",
    settledAt: minutesAgo(120),
    settlementSource: "agent",
    pullRequests: [pullRequest(state)],
  });

/** An agent settled it with its pull request still open; its brief's pick is to leave it settled. */
const kept = threadShell("kept", {
  settledOverride: "settled",
  settledAt: minutesAgo(120),
  settlementSource: "agent",
  pullRequests: [pullRequest("open")],
  latestRunCompletedAt: minutesAgo(180),
  updatedAt: minutesAgo(120),
});

/** The user looked at it after its last run finished, so it is idle. */
const looked = threadShell("looked", {
  latestRunCompletedAt: minutesAgo(300),
  updatedAt: minutesAgo(300),
  lastVisitedAt: minutesAgo(200),
});

const learned = Effect.gen(function* () {
  const log = yield* NextStepOffers.NextStepOfferLog;
  const examples = yield* log.examples({
    projectId: HOME_PROJECT,
    before: DateTime.makeUnsafe(NOW_MS + 60 * MINUTE),
    limit: 10,
  });
  return examples.map((example) => example.action).sort();
});

describe("CeoMode", () => {
  it.effect(
    "writes briefs for the front of the line before anyone opens CTO mode, and writes one again only when its thread gets a new run",
    () =>
      withCeoMode(
        [finished("a", 1), finished("b", 2), finished("c", 3)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          // No client is open yet; the two cards within the read-ahead depth get written anyway.
          const written = [yield* Queue.take(world.requests), yield* Queue.take(world.requests)];
          assert.deepStrictEqual(written.map((request) => request.thread.id).sort(), ["a", "b"]);

          yield* open(ceo);
          const line = yield* lineWhere(ceo, briefsReady(2));
          assert.deepStrictEqual(
            line.cards.map((card) => [card.threadId, card.brief.status]),
            [
              ["a", "ready"],
              ["b", "ready"],
              ["c", "queued"],
            ],
          );
          assert.strictEqual(world.briefRequests.length, 2);

          yield* world.update(
            threadShell("b", {
              latestRunId: RunId.make("run:b2"),
              latestRunCompletedAt: minutesAgo(1),
            }),
          );
          yield* deliverChanges;
          const after = yield* lineWhere(
            ceo,
            (next) => next.cards[0]?.threadId === "b" && next.cards[0].brief.status === "ready",
          );
          assert.deepStrictEqual(
            after.cards.map((card) => card.threadId),
            ["b", "a", "c"],
          );
          // Only the thread that changed got a new brief; the other one came from the cache.
          assert.strictEqual(world.briefRequests.length, 3);
          assert.include(world.briefRequests[2]?.briefKey, "run:b2");
          const store = yield* CeoStore.CeoStore;
          const cached = yield* store.getBrief(after.cards[0]!.threadId, after.cards[0]!.briefKey);
          assert.isTrue(Option.isSome(cached));
        }),
      ),
  );

  it.effect(
    "shows a fallback brief without keeping it, and after 10 minutes tries the writer again with the fallback still on the card",
    () => {
      // Filled in once the first write is done, so only the retry waits.
      const gates = new Map<string, Deferred.Deferred<void>>();
      const fallbackOf = (line: CeoLine) => {
        const brief = line.cards[0]?.brief;
        return brief?.status === "ready" ? brief.brief.writer.fallback : undefined;
      };
      return withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          const store = yield* CeoStore.CeoStore;
          yield* open(ceo);
          const first = yield* lineWhere(ceo, briefsReady(1));
          const card = first.cards[0]!;
          assert.deepStrictEqual(fallbackOf(first), { reason: "timed_out" });
          const cacheKey = world.briefRequests[0]!.briefKey;
          // Shown, but not stored, so a restart doesn't keep it either.
          assert.isTrue(Option.isNone(yield* store.getBrief(card.threadId, cacheKey)));

          const retry = yield* Deferred.make<void>();
          gates.set(card.threadId, retry);
          yield* TestClock.adjust("9 minutes");
          assert.strictEqual(world.briefRequests.length, 1);
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(world.requests);
          assert.strictEqual((yield* Queue.take(world.requests)).briefKey, cacheKey);
          const during = yield* lineWhere(ceo, (line) => line.cards.length === 1);
          assert.deepStrictEqual(fallbackOf(during), { reason: "timed_out" });

          yield* Deferred.succeed(retry, undefined);
          const retried = yield* lineWhere(
            ceo,
            (line) => line.cards[0]?.brief.status === "ready" && fallbackOf(line) === undefined,
          );
          assert.strictEqual(world.briefRequests.length, 2);
          assert.strictEqual(retried.cards[0]?.briefKey, cacheKey);
          assert.notStrictEqual(retried.cards[0]?.briefKey, card.briefKey);
          assert.isTrue(Option.isSome(yield* store.getBrief(card.threadId, cacheKey)));
          const stale = yield* ceo.act(
            tap(first, 0, { kind: "option", index: 0 }, "previous-options"),
          );
          assert.strictEqual(stale.outcome, "stale");
          assert.deepStrictEqual(world.sent, []);
        }),
        { readAheadDepth: 1, fallbacks: 1, gates },
      );
    },
  );

  it.effect("counts retries of fallback briefs among the three writes at a time", () => {
    const gates = new Map<string, Deferred.Deferred<void>>();
    return withCeoMode(
      ["a", "b", "c", "d"].map((id, index) => finished(id, index + 1)),
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        const startedFor = Queue.take(world.requests).pipe(
          Effect.map((request) => request.thread.id),
        );
        yield* open(ceo);
        yield* lineWhere(ceo, briefsReady(4));
        for (const id of ["a", "b", "c", "d"]) gates.set(id, yield* Deferred.make<void>());
        for (let first = 0; first < 4; first++) yield* startedFor;

        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual([yield* startedFor, yield* startedFor, yield* startedFor].sort(), [
          "a",
          "b",
          "c",
        ]);
        yield* deliverChanges;
        assert.strictEqual(world.briefRequests.length, 7);

        yield* Deferred.succeed(gates.get("a")!, undefined);
        assert.strictEqual(yield* startedFor, "d");
      }),
      { readAheadDepth: 4, fallbacks: 4, gates },
    );
  });

  it.effect(
    "tries the writer for a fallback brief again after 10, 30 and 90 minutes, then keeps the fallback",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          yield* lineWhere(ceo, briefsReady(1));
          const triesAfter = (wait: Parameters<typeof TestClock.adjust>[0]) =>
            Effect.gen(function* () {
              yield* TestClock.adjust(wait);
              yield* deliverChanges;
              return world.briefRequests.length;
            });
          // Each wait counts from the fallback the try before it left.
          assert.strictEqual(yield* triesAfter("9 minutes"), 1);
          assert.strictEqual(yield* triesAfter("1 minute"), 2);
          assert.strictEqual(yield* triesAfter("29 minutes"), 2);
          assert.strictEqual(yield* triesAfter("1 minute"), 3);
          assert.strictEqual(yield* triesAfter("89 minutes"), 3);
          assert.strictEqual(yield* triesAfter("1 minute"), 4);
          assert.strictEqual(yield* triesAfter("1 day"), 4);
          const line = yield* lineWhere(ceo, (next) => next.cards.length === 1);
          const brief = line.cards[0]?.brief;
          assert.deepStrictEqual(brief?.status === "ready" ? brief.brief.writer.fallback : null, {
            reason: "timed_out",
          });
        }),
        { readAheadDepth: 1, fallbacks: 4 },
      ),
  );

  it.effect(
    "tries the writer for a failed brief again after 10, 30 and 90 minutes with no client open, then keeps the failure",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          // Nobody opens CTO mode until the end, so its own timer starts every try.
          yield* Queue.take(world.requests);
          const triesAfter = (wait: Parameters<typeof TestClock.adjust>[0]) =>
            Effect.gen(function* () {
              yield* TestClock.adjust(wait);
              yield* deliverChanges;
              return world.briefRequests.length;
            });
          // Each wait counts from the end of the try before it; the steps allow for the 30-second timer.
          assert.strictEqual(yield* triesAfter("9 minutes"), 1);
          assert.strictEqual(yield* triesAfter("2 minutes"), 2);
          assert.strictEqual(yield* triesAfter("28 minutes"), 2);
          assert.strictEqual(yield* triesAfter("2 minutes"), 3);
          assert.strictEqual(yield* triesAfter("88 minutes"), 3);
          assert.strictEqual(yield* triesAfter("2 minutes"), 4);
          assert.strictEqual(yield* triesAfter("1 day"), 4);

          // A client that opens CTO mode afterwards sees the failure and starts no fifth try.
          yield* open(ceo);
          const line = yield* lineWhere(ceo, (next) => next.cards.length === 1);
          assert.strictEqual(line.cards[0]?.brief.status, "failed");
          yield* deliverChanges;
          assert.strictEqual(world.briefRequests.length, 4);
        }),
        { readAheadDepth: 1, failures: 4 },
      ),
  );

  it.effect("never tries the writer again for a fallback whose cause won't pass by itself", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        yield* open(ceo);
        yield* lineWhere(ceo, briefsReady(1));
        yield* TestClock.adjust("3 hours");
        yield* deliverChanges;
        assert.strictEqual(world.briefRequests.length, 1);
      }),
      { readAheadDepth: 1, fallbacks: 1, lastingFallbacks: true },
    ),
  );

  it.effect("doesn't count a try of the writer that was cancelled before it ended", () => {
    const gates = new Map<string, Deferred.Deferred<void>>();
    return withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        const triesOfA = () => world.briefRequests.filter((request) => request.thread.id === "a");
        yield* open(ceo);
        yield* lineWhere(ceo, briefsReady(1));
        const retry = yield* Deferred.make<void>();
        gates.set("a", retry);
        yield* TestClock.adjust("10 minutes");
        yield* deliverChanges;
        assert.strictEqual(triesOfA().length, 2);

        // A newer card takes the only place ahead, which cancels a's try.
        yield* world.update(finished("c", 0));
        yield* deliverChanges;
        assert.deepStrictEqual(world.cancelled, ["a"]);

        // Back at the front, a is tried again at once: the cancelled try didn't count.
        yield* world.update(runningShell(world.shells.get(ThreadId.make("c"))!, "run:c2"));
        yield* deliverChanges;
        assert.strictEqual(triesOfA().length, 3);

        // Once that try ends, the next one waits 30 minutes, as after a first try, not 90.
        yield* Deferred.succeed(retry, undefined);
        yield* deliverChanges;
        yield* TestClock.adjust("29 minutes");
        yield* deliverChanges;
        assert.strictEqual(triesOfA().length, 3);
        yield* TestClock.adjust("2 minutes");
        yield* deliverChanges;
        assert.strictEqual(triesOfA().length, 4);
      }),
      { readAheadDepth: 1, fallbacks: 5, gates },
    );
  });

  it.effect(
    "writes a card's brief again with a new brief model, even after a fallback that seemed lasting",
    () => {
      const otherModel = createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-other-model",
      );
      return withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* open(ceo);
          yield* lineWhere(ceo, briefsReady(1));
          yield* TestClock.adjust("3 hours");
          yield* deliverChanges;
          assert.strictEqual(world.briefRequests.length, 1);

          yield* settings.updateSettings({ ceoBriefModelSelection: otherModel });
          yield* deliverChanges;
          assert.strictEqual(world.briefRequests.length, 2);
          assert.deepStrictEqual(world.briefRequests[1]?.modelSelection, otherModel);
          const line = yield* lineWhere(ceo, (next) => {
            const brief = next.cards[0]?.brief;
            return brief?.status === "ready" && brief.brief.writer.fallback === undefined;
          });
          assert.strictEqual(line.cards[0]?.threadId, "a");
        }),
        { readAheadDepth: 1, fallbacks: 1, lastingFallbacks: true },
      );
    },
  );

  it.effect(
    "writes a card's brief again when the brief model's provider is turned on, after a fallback that seemed lasting",
    () => {
      // Chosen, so the brief model doesn't follow the provider settings as the default one does.
      const model = createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-chosen");
      return withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* open(ceo);
          yield* lineWhere(ceo, briefsReady(1));
          assert.strictEqual(world.briefRequests.length, 1);

          const turnedOn = { driver: ProviderDriverKind.make("claudeAgent"), enabled: true };
          const before = (yield* settings.getSettings).providerInstances[model.instanceId];
          assert.notDeepEqual(before, turnedOn);
          yield* settings.updateSettings({ providerInstances: { [model.instanceId]: turnedOn } });
          yield* deliverChanges;
          assert.strictEqual(world.briefRequests.length, 2);
          assert.deepStrictEqual(world.briefRequests[1]?.modelSelection, model);
        }),
        { readAheadDepth: 1, fallbacks: 1, lastingFallbacks: true, briefModel: model },
      );
    },
  );

  it.effect("writes three briefs at a time and keeps the rest of the cards queued", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* withCeoMode(
        ["a", "b", "c", "d", "e"].map((id, index) => finished(id, index + 1)),
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          for (let started = 0; started < 3; started++) yield* Queue.take(world.requests);
          yield* open(ceo);
          const waiting = yield* lineWhere(
            ceo,
            (line) => line.cards.filter((card) => card.brief.status === "writing").length === 3,
          );
          assert.deepStrictEqual(waiting.cards.map((card) => card.brief.status).sort(), [
            "queued",
            "queued",
            "writing",
            "writing",
            "writing",
          ]);
          assert.strictEqual(world.briefRequests.length, 3);

          yield* Deferred.succeed(gate, undefined);
          yield* lineWhere(ceo, briefsReady(5));
          assert.strictEqual(world.briefRequests.length, 5);
        }),
        { gate, readAheadDepth: 5 },
      );
    }),
  );

  it.effect(
    "holds an action for its undo window, sends nothing when undone, and sends it once when not",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, briefsReady(1));

          const first = yield* ceo.act(tap(line, 0, { kind: "option", index: 0 }, "tap-1"));
          if (first.outcome !== "pending")
            throw new Error(`expected pending, got ${first.outcome}`);
          assert.strictEqual(
            first.commitsAt,
            DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + 5_000)),
          );
          const held = yield* lineWhere(ceo, (next) => next.pending.length === 1);
          assert.deepStrictEqual(held.cards, []);
          assert.strictEqual(held.pending[0]?.summary, "Ship it");

          assert.deepStrictEqual(yield* ceo.undo({ actionId: first.actionId }), {
            outcome: "undone",
          });
          yield* TestClock.adjust("10 seconds");
          assert.deepStrictEqual(world.sent, []);
          const back = yield* lineWhere(
            ceo,
            (next) => next.cards.length === 1 && next.pending.length === 0,
          );
          assert.strictEqual(back.notes.at(-1)?.kind, "undone");
          assert.strictEqual(back.notes.at(-1)?.actionId, first.actionId);

          const second = yield* ceo.act(tap(back, 0, { kind: "option", index: 0 }, "tap-2"));
          if (second.outcome !== "pending")
            throw new Error(`expected pending, got ${second.outcome}`);
          // A retried request gets the first answer instead of a second action.
          assert.deepStrictEqual(
            yield* ceo.act(tap(back, 0, { kind: "option", index: 0 }, "tap-2")),
            second,
          );
          yield* TestClock.adjust("5 seconds");
          const done = yield* lineWhere(ceo, (next) =>
            next.notes.some((note) => note.kind === "sent"),
          );
          assert.deepStrictEqual(done.cards, []);
          assert.strictEqual(
            done.notes.find((note) => note.kind === "sent")?.actionId,
            second.actionId,
          );
          assert.strictEqual(world.sent.length, 1);
          const [sent] = world.sent;
          assert.strictEqual(sent?.source, "mobile");
          assert.strictEqual(sent?.command.type, "message.dispatch");
          if (sent?.command.type === "message.dispatch")
            assert.strictEqual(sent.command.text, "ship it");
          assert.deepStrictEqual(yield* ceo.undo({ actionId: second.actionId }), {
            outcome: "too_late",
          });

          // The thread now runs the message, so it stays off the line, with no note about it.
          yield* deliverChanges;
          const settled = yield* lineWhere(ceo, (next) => next.working === 1);
          assert.deepStrictEqual(settled.cards, []);
          assert.isFalse(settled.notes.some((note) => note.kind === "started_running"));

          const log = yield* NextStepOffers.NextStepOfferLog;
          const examples = yield* log.examples({
            projectId: HOME_PROJECT,
            before: DateTime.makeUnsafe(NOW_MS + 60 * MINUTE),
            limit: 10,
          });
          assert.deepStrictEqual(
            examples.map((example) => example.action),
            ['tapped "Ship it"'],
          );
        }),
      ),
  );

  it.effect(
    "never steers: a reply to a thread that started running before the commit is not sent",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, briefsReady(1));
          const result = yield* ceo.act(
            tap(line, 0, { kind: "reply", text: "also update the changelog" }, "reply-1"),
          );
          if (result.outcome !== "pending") throw new Error("expected a pending reply");

          // The user types into the thread before the undo window ends.
          yield* world.update(
            runningShell(world.shells.get(line.cards[0]!.threadId)!, "run:a:typed"),
          );
          yield* deliverChanges;
          yield* TestClock.adjust("5 seconds");
          const after = yield* lineWhere(ceo, (next) =>
            next.notes.some((note) => note.kind === "stale"),
          );
          assert.deepStrictEqual(world.sent, []);
          assert.strictEqual(
            after.notes.find((note) => note.kind === "stale")?.actionId,
            result.actionId,
          );
          assert.deepStrictEqual(after.cards, []);
        }),
      ),
  );

  it.effect("drops a thread that starts running from the line with a note", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        yield* open(ceo);
        yield* lineWhere(ceo, (line) => line.cards.length === 1);
        yield* world.update(runningShell(world.shells.get(threadShell("a").id)!, "run:a2"));
        yield* deliverChanges;
        const line = yield* lineWhere(ceo, (next) => next.cards.length === 0);
        assert.strictEqual(line.notes.at(-1)?.kind, "started_running");
        assert.strictEqual(line.working, 1);
      }),
    ),
  );

  it.effect("moves a skipped card to the end of the line and records the skip", () =>
    withCeoMode(
      [finished("a", 1), finished("b", 2)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        yield* open(ceo);
        const line = yield* lineWhere(ceo, briefsReady(2));
        assert.deepStrictEqual(yield* ceo.act(tap(line, 0, { kind: "skip" }, "skip-1")), {
          outcome: "done",
        });
        const after = yield* lineWhere(ceo, (next) => next.cards[0]?.threadId === "b");
        assert.deepStrictEqual(
          after.cards.map((card) => [card.threadId, card.skipped]),
          [
            ["b", false],
            ["a", true],
          ],
        );
        const log = yield* NextStepOffers.NextStepOfferLog;
        const examples = yield* log.examples({
          projectId: HOME_PROJECT,
          before: DateTime.makeUnsafe(NOW_MS + 60 * MINUTE),
          limit: 10,
        });
        assert.deepStrictEqual(
          examples.map((example) => example.action),
          ["skipped it for later"],
        );
      }),
    ),
  );

  it.effect("turns down an action on a card whose thread changed since it was shown", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        yield* open(ceo);
        const line = yield* lineWhere(ceo, briefsReady(1));
        const result = yield* ceo.act({
          ...tap(line, 0, { kind: "settle" }, "settle-old"),
          briefKey: "run:a:older|-|-|active",
        });
        assert.strictEqual(result.outcome, "stale");
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(world.sent, []);
      }),
    ),
  );

  it.effect(
    "shows a thread an agent settled while still asking something, and keeps quiet about it once the user leaves it settled",
    () =>
      withCeoMode(
        [
          threadShell("s", {
            settledOverride: "settled",
            settledAt: minutesAgo(120),
            settlementSource: "agent",
          }),
        ],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          const line = yield* lineWhere(
            ceo,
            (next) =>
              next.cards[0]?.reason === "settled_too_early" &&
              next.cards[0].brief.status === "ready",
          );
          assert.strictEqual(world.briefRequests[0]?.settledSignal, "asks");

          yield* ceo.act(tap(line, 0, { kind: "settle" }, "leave-settled"));
          yield* TestClock.adjust("5 seconds");
          const after = yield* lineWhere(ceo, (next) =>
            next.notes.some((note) => note.kind === "sent"),
          );
          assert.deepStrictEqual(after.cards, []);
          // It was settled already, so nothing goes to the thread.
          assert.deepStrictEqual(world.sent, []);
          const store = yield* CeoStore.CeoStore;
          assert.deepStrictEqual(
            [...(yield* store.confirmedSettles)],
            [[line.cards[0]!.threadId, line.cards[0]!.briefKey]],
          );
        }),
        { replies: new Map([["s", "Opened the pull request. Want me to merge it?"]]) },
      ),
  );

  it.effect("shows a brief that breaks the card's limits as failed instead of passing it on", () =>
    withCeoMode(
      [finished("chatty", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        yield* open(ceo);
        const line = yield* lineWhere(ceo, (next) => next.cards[0]?.brief.status === "failed");
        assert.strictEqual(line.cards[0]?.threadId, "chatty");
      }),
    ),
  );

  it.effect("counts working threads and tokens per minute from finished turns", () =>
    withCeoMode(
      [
        runningShell(threadShell("w1"), "run:w1:2", 20),
        runningShell(threadShell("w2"), "run:w2:2", 5),
        finished("idle", 1),
      ],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        yield* open(ceo);
        yield* Queue.offer(world.changes, {
          kind: "tokens",
          turnId: "turn-1",
          sample: { startedAtMs: NOW_MS - 10 * MINUTE, completedAtMs: NOW_MS, tokens: 30_000 },
        });
        yield* deliverChanges;
        // The fleet goes out with each tick.
        yield* TestClock.adjust("30 seconds");
        const fleet = yield* fleetWhere(ceo, (next) => next.tokensPerMinute > 0);
        assert.strictEqual(fleet.tokensPerMinute, 2_000);
        assert.deepStrictEqual(
          fleet.working.map((thread) => [thread.threadId, thread.startedAt]).sort(),
          [
            ["w1", DateTime.formatIso(minutesAgo(20))],
            ["w2", DateTime.formatIso(minutesAgo(5))],
          ],
        );
        assert.strictEqual(fleet.today.peakWorking, 2);
      }),
    ),
  );

  it.effect("saves a new high of working threads when it happens, not on the next fleet tick", () =>
    withCeoMode(
      [runningShell(threadShell("w1"), "run:w1:2", 5), finished("a", 1), finished("b", 2)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        yield* open(ceo);
        yield* fleetWhere(ceo, (fleet) => fleet.working.length === 1);
        for (const id of ["a", "b"]) {
          yield* world.update(runningShell(world.shells.get(ThreadId.make(id))!, `run:${id}:2`));
        }
        yield* deliverChanges;
        const busiest = yield* fleetWhere(ceo, (fleet) => fleet.working.length === 3);
        assert.strictEqual(busiest.today.peakWorking, 3);

        // Both finish long before the next tick, and the high stays saved.
        for (const id of ["a", "b"]) {
          yield* world.update(
            threadShell(id, {
              latestRunId: RunId.make(`run:${id}:2`),
              latestRunCompletedAt: minutesAgo(0),
            }),
          );
        }
        yield* deliverChanges;
        yield* fleetWhere(ceo, (fleet) => fleet.working.length === 1);
        const store = yield* CeoStore.CeoStore;
        const day = yield* DateTime.nowInCurrentZone.pipe(
          DateTime.withCurrentZoneLocal,
          Effect.map((now) => DateTime.formatIsoDate(now)),
        );
        const saved = yield* store.days(day);
        assert.strictEqual(saved.today.peakWorking, 3);
        assert.strictEqual(saved.records.peakWorking?.value, 3);
      }),
    ),
  );

  it.effect("counts an answered card in today's numbers and the streak right away", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        yield* open(ceo);
        const line = yield* lineWhere(ceo, briefsReady(1));
        yield* ceo.act(tap(line, 0, { kind: "snooze" }, "snooze-1"));
        yield* TestClock.adjust("5 seconds");
        yield* lineWhere(ceo, (next) => next.notes.some((note) => note.kind === "sent"));
        // Well before the next 30-second tick.
        const fleet = yield* fleetWhere(ceo, () => true);
        assert.strictEqual(fleet.today.cardsAnswered, 1);
        assert.strictEqual(fleet.streak, 1);
      }),
    ),
  );

  it.effect("does nothing while its Labs switch is off", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        const error = yield* ceo.subscribe.pipe(Stream.runHead, Effect.flip);
        assert.strictEqual(error.reason, "disabled");
        const act = yield* ceo
          .act({
            threadId: threadShell("a").id,
            briefKey: "run:a|-|-|active",
            action: { kind: "settle" },
            via: "tap",
            clientActionId: "off-1",
          })
          .pipe(Effect.flip);
        assert.strictEqual(act.reason, "disabled");
        yield* TestClock.adjust("1 minute");
        assert.deepStrictEqual(world.sent, []);
        assert.deepStrictEqual(world.briefRequests, []);
      }),
      { enabled: false },
    ),
  );

  it.effect(
    "cancels a brief write once its card falls past the read-ahead depth or leaves the line",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        yield* withCeoMode(
          [finished("a", 1), finished("b", 2)],
          Effect.gen(function* () {
            const world = yield* World;
            const startedFor = Queue.take(world.requests).pipe(
              Effect.map((request) => request.thread.id),
            );
            assert.deepStrictEqual([yield* startedFor, yield* startedFor].sort(), ["a", "b"]);

            // A newer card at the front pushes b past the read-ahead depth of two.
            yield* world.update(finished("c", 0));
            yield* deliverChanges;
            assert.strictEqual(yield* startedFor, "c");
            assert.deepStrictEqual(world.cancelled, ["b"]);

            // a starts running and leaves the line, which brings b back within the depth.
            yield* world.update(runningShell(world.shells.get(ThreadId.make("a"))!, "run:a2"));
            yield* deliverChanges;
            assert.strictEqual(yield* startedFor, "b");
            assert.deepStrictEqual(world.cancelled, ["b", "a"]);
          }),
          { gate },
        );
      }),
  );

  it.effect(
    "rechecks one card without sending, moves on and rejects picks from before it changed",
    () =>
      Effect.gen(function* () {
        const gates = new Map<string, Deferred.Deferred<void>>();
        const gate = yield* Deferred.make<void>();
        yield* withCeoMode(
          [finished("a", 1), finished("b", 2)],
          Effect.gen(function* () {
            const ceo = yield* CeoMode.CeoMode;
            const world = yield* World;
            yield* open(ceo);
            const before = yield* lineWhere(ceo, briefsReady(2));
            gates.set("a", gate);
            const request = tap(
              before,
              0,
              { kind: "refresh", question: "Did CI pass?" },
              "refresh-a",
            );
            assert.deepStrictEqual(yield* ceo.act(request), { outcome: "done" });
            const next = yield* lineWhere(ceo, (line) => line.cards.length === 1);
            assert.strictEqual(next.cards[0]?.threadId, "b");
            assert.strictEqual(next.checking?.length, 1);
            yield* ceo.act(request);
            yield* Deferred.succeed(gate, undefined);
            const after = yield* lineWhere(ceo, briefsReady(2));
            assert.strictEqual(after.cards[0]?.threadId, "a");
            assert.strictEqual(world.briefRequests.length, 3);
            assert.strictEqual(world.briefRequests[2]?.recheck, "Did CI pass?");
            assert.strictEqual(
              (yield* ceo.act(tap(before, 0, { kind: "option", index: 0 }, "old"))).outcome,
              "stale",
            );
            assert.deepStrictEqual(after.pending, []);
          }),
          { gates, readAheadDepth: 2 },
        );
      }),
  );
  it.effect("starts a manual check immediately when all three writers are busy reading ahead", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* withCeoMode(
        ["a", "b", "c", "d"].map((id, index) => finished(id, index + 1)),
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, (next) => next.cards.length === 4);
          for (let i = 0; i < 3; i++) yield* Queue.take(world.requests);
          yield* ceo.act(tap(line, 3, { kind: "refresh" }, "check-d"));
          yield* deliverChanges;
          assert.deepStrictEqual(world.cancelled, ["c"]);
          assert.strictEqual(world.briefRequests[3]?.thread.id, "d");
        }),
        { gate, readAheadDepth: 4 },
      );
    }),
  );

  it.effect(
    "gives the next free writer to the front of the line, ahead of cards that were already waiting",
    () =>
      Effect.gen(function* () {
        const gates = new Map(
          yield* Effect.forEach(["a", "b", "c"], (id) =>
            Deferred.make<void>().pipe(Effect.map((gate) => [id, gate] as const)),
          ),
        );
        yield* withCeoMode(
          ["a", "b", "c", "d", "e"].map((id, index) => finished(id, index + 1)),
          Effect.gen(function* () {
            const world = yield* World;
            const startedFor = Queue.take(world.requests).pipe(
              Effect.map((request) => request.thread.id),
            );
            const first = [yield* startedFor, yield* startedFor, yield* startedFor];
            assert.deepStrictEqual(first.sort(), ["a", "b", "c"]);

            yield* world.update(finished("f", 0));
            yield* deliverChanges;
            yield* Deferred.succeed(gates.get("a")!, undefined);
            assert.strictEqual(yield* startedFor, "f");
          }),
          { gates, readAheadDepth: 5 },
        );
      }),
  );

  it.effect.each([
    { state: "resolved", digest: "pending-question=resolved", live: false, followup: false },
    {
      state: "other work",
      digest: "pr=merged;pending-question=yes-stale",
      live: false,
      followup: true,
    },
    { state: "partial", digest: "pending-question=resolved", live: false, followup: false },
    { state: "live form", digest: "pending-question=resolved", live: true, followup: false },
    { state: "unconfirmed", digest: "pending-question=yes", live: false, followup: false },
  ])(
    "reconciles a saved brief against the actual pending question ($state)",
    ({ state, digest, live, followup }) =>
      Effect.gen(function* () {
        const fullRead = yield* Deferred.make<void>();
        const item = askedView.item;
        if (!item || item.type !== "user_input_request") throw new Error("Missing request");
        const questions =
          state === "partial"
            ? [...item.questions, { ...whichDatabase, id: "q2", question: "When should it run?" }]
            : item.questions;
        const source = live
          ? asking
          : threadShell("asking", {
              status: "cancelled",
              pendingRuntimeRequest: asking.pendingRuntimeRequest,
            });
        yield* withCeoMode(
          [source, finished("next", 1)],
          Effect.gen(function* () {
            const store = yield* CeoStore.CeoStore;
            const world = yield* World;
            yield* store.putBrief({
              threadId: source.id,
              briefKey: ceoBriefKey(source),
              fromRunId: source.latestRunId,
              writtenAt: DateTime.formatIso(minutesAgo(30)),
              writer: { kind: "agent", modelSelection: null, durationMs: 1000 },
              verdict: followup ? "decide" : "settle",
              confidence: "high",
              headline: "The migration ran on staging.",
              needs: followup ? "Back up the logs?" : "nothing",
              pendingQuestion: followup ? whichDatabase.question : null,
              options: followup ? [ship] : [],
              recommended: followup ? 0 : null,
              spokenText: whichDatabase.question,
              snoozeUntil: null,
              wakeReason: null,
              factsDigest: digest,
              looseEnds: [
                {
                  kind: "question",
                  what: "Migration target",
                  evidence: "User chose staging",
                  coveredBy: "Parent thread",
                },
              ],
              unverified: [],
            });
            const ceo = yield* CeoMode.CeoMode;
            yield* open(ceo);
            yield* Deferred.succeed(fullRead, undefined);
            const line = yield* lineWhere(
              ceo,
              (next) =>
                next.cards.some((c) => c.threadId === "next" && c.brief.status === "ready") &&
                next.cards.every((c) => !c.questionUnread),
            );
            const current = line.cards.find((c) => c.threadId === source.id);
            if (state === "resolved") {
              assert.isUndefined(current);
              assert.strictEqual(line.toGo, 1);
              yield* world.update(
                runningShell({ ...source, pendingRuntimeRequest: null }, "run:new"),
              );
              yield* deliverChanges;
              yield* world.update({ ...source, latestRunId: RunId.make("run:new") });
              yield* deliverChanges;
              const back = yield* lineWhere(ceo, (next) =>
                next.cards.some((c) => c.threadId === source.id),
              );
              assert.strictEqual(back.cards[0]?.question?.requestId, ASKED);
            } else if (followup) {
              assert.strictEqual(current?.reason, "idle");
              assert.isNull(current?.question);
              if (current?.brief.status !== "ready") throw new Error("Missing saved brief");
              assert.isNull(current.brief.brief.pendingQuestion);
              assert.strictEqual(current.brief.brief.spokenText, "The migration ran on staging.");
              assert.strictEqual(current.brief.brief.needs, "Back up the logs?");
              assert.deepStrictEqual(current.brief.brief.options, [ship]);
            } else {
              assert.strictEqual(current?.reason, "waiting");
              assert.strictEqual(current?.question?.requestId, ASKED);
            }
            assert.deepStrictEqual(world.sent, []);
          }),
          {
            fullRead,
            asked: new Map([
              [
                ASKED,
                {
                  ...askedView,
                  item: { ...item, questions },
                  questions,
                  answer: live ? "live" : "message",
                },
              ],
            ]),
          },
        );
      }),
  );

  it.effect(
    "snoozes a card waiting on the user's answer after the undo window, and turns down a settle at once",
    () =>
      withCeoMode(
        [asking],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, (next) => (next.cards[0]?.question ?? null) !== null);
          assert.strictEqual(line.cards[0]?.question?.answeredBy, "card");

          // Its run waits for the answer, so the thread can't be settled yet.
          const settle = yield* ceo.act(tap(line, 0, { kind: "settle" }, "settle-1"));
          assert.strictEqual(settle.outcome, "stale");
          assert.deepStrictEqual((yield* lineWhere(ceo, () => true)).pending, []);

          const snooze = yield* ceo.act(tap(line, 0, { kind: "snooze" }, "snooze-1"));
          assert.strictEqual(snooze.outcome, "pending");
          yield* TestClock.adjust("5 seconds");
          const after = yield* lineWhere(ceo, (next) =>
            next.notes.some((note) => note.kind === "sent" || note.kind === "stale"),
          );
          assert.deepStrictEqual(
            after.notes.map((note) => note.kind),
            ["sent"],
          );
          assert.deepStrictEqual(
            world.sent.map((sent) => sent.command.type),
            ["thread.snooze"],
          );
          assert.deepStrictEqual(after.cards, []);
        }),
        { asked: new Map([[ASKED, askedView]]) },
      ),
  );

  it.effect(
    "records a message that went out when its snooze time had passed, and moves a late snooze to tomorrow",
    () =>
      withCeoMode(
        [finished("late-send", 1), finished("late-snooze", 2)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, briefsReady(2));
          yield* ceo.act(tap(line, 0, { kind: "option", index: 0 }, "late-send"));
          yield* ceo.act(tap(line, 1, { kind: "option", index: 1 }, "late-snooze"));
          yield* TestClock.adjust("5 seconds");
          const after = yield* lineWhere(
            ceo,
            (next) =>
              next.notes.filter((note) => note.kind === "sent" || note.kind === "failed").length ===
              2,
          );
          const noted = (threadId: string) =>
            after.notes.find((note) => note.threadId === threadId)?.text;
          assert.deepStrictEqual(
            [noted("late-send"), noted("late-snooze")],
            [
              "Merge, check at 2 (its snooze time had passed, so it was not snoozed)",
              "Check at 2 (its snooze time had passed, so it sleeps until 8 AM tomorrow)",
            ],
          );
          assert.deepStrictEqual(
            sentTo(world, "late-send").map((command) => command.type),
            ["message.dispatch"],
          );
          const [snooze] = sentTo(world, "late-snooze");
          if (snooze?.type !== "thread.snooze")
            throw new Error(`expected a snooze: ${snooze?.type}`);
          assert.isAbove(DateTime.toEpochMillis(DateTime.makeUnsafe(snooze.snoozedUntil)), NOW_MS);
          assert.deepStrictEqual(yield* learned, [
            'tapped "Check at 2"',
            'tapped "Merge, check at 2"',
          ]);
        }),
      ),
  );

  it.effect("records a message that went out when the snooze after it was turned down", () =>
    withCeoMode(
      [finished("busy", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        world.rejects.add("thread.snooze");
        yield* open(ceo);
        const line = yield* lineWhere(ceo, briefsReady(1));
        yield* ceo.act(tap(line, 0, { kind: "option", index: 0 }, "busy-1"));
        yield* TestClock.adjust("5 seconds");
        const after = yield* lineWhere(ceo, (next) =>
          next.notes.some((note) => note.kind === "sent" || note.kind === "failed"),
        );
        assert.deepStrictEqual(
          after.notes.map((note) => [note.kind, note.text]),
          [["sent", "Merge, check tomorrow (sent, but not snoozed)"]],
        );
        assert.deepStrictEqual(
          world.sent.map((sent) => sent.command.type),
          ["message.dispatch"],
        );
        assert.deepStrictEqual(yield* learned, ['tapped "Merge, check tomorrow"']);
      }),
    ),
  );

  it.effect("does not record an action that sends nothing once its thread moved on", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        yield* open(ceo);
        const line = yield* lineWhere(ceo, briefsReady(1));
        // "Not now" only moves the card to the back of the line, so nothing goes to the thread.
        const notNow = yield* ceo.act(tap(line, 0, { kind: "option", index: 1 }, "not-now"));
        assert.strictEqual(notNow.outcome, "pending");
        yield* world.update(
          threadShell("a", {
            latestRunId: RunId.make("run:a2"),
            latestRunCompletedAt: minutesAgo(1),
          }),
        );
        yield* deliverChanges;
        yield* TestClock.adjust("5 seconds");
        const after = yield* lineWhere(ceo, (next) =>
          next.notes.some((note) => note.kind === "stale" || note.kind === "sent"),
        );
        assert.deepStrictEqual(
          after.notes.map((note) => note.kind),
          ["stale"],
        );
        assert.deepStrictEqual(yield* learned, []);
      }),
    ),
  );

  it.effect("answers a retry that arrives while the first request is decided with its answer", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const world = yield* World;
        const settingsHold = yield* SettingsHold;
        yield* open(ceo);
        const line = yield* lineWhere(ceo, briefsReady(1));
        const input = tap(line, 0, { kind: "option", index: 0 }, "twice");

        // The first request stops partway through deciding; the retry arrives meanwhile.
        const hold = yield* settingsHold.start;
        const first = yield* Effect.forkChild(ceo.act(input));
        yield* hold.reached;
        const retry = yield* Effect.forkChild(ceo.act(input));
        for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;
        yield* hold.release;
        const answer = yield* Fiber.join(first);
        assert.strictEqual(answer.outcome, "pending");
        assert.deepStrictEqual(yield* Fiber.join(retry), answer);

        yield* TestClock.adjust("5 seconds");
        yield* lineWhere(ceo, (next) => next.notes.some((note) => note.kind === "sent"));
        assert.strictEqual(world.sent.length, 1);
      }),
    ),
  );

  it.effect(
    "drops an action in its undo window when switched off, and acts on its retry once back on",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          const settings = yield* ServerSettings.ServerSettingsService;
          const line = yield* lineWhere(ceo, briefsReady(1));
          const input = tap(line, 0, { kind: "option", index: 0 }, "tap-1");
          assert.strictEqual((yield* ceo.act(input)).outcome, "pending");
          const view = yield* ceo.subscribe.pipe(Stream.runDrain, Effect.flip, Effect.forkChild);

          yield* settings.updateSettings({ ceoModeEnabled: false });
          yield* deliverChanges;
          assert.strictEqual((yield* Fiber.join(view)).reason, "disabled");
          yield* TestClock.adjust("10 seconds");
          assert.deepStrictEqual(world.sent, []);
          assert.strictEqual((yield* ceo.act(input).pipe(Effect.flip)).reason, "disabled");

          yield* settings.updateSettings({ ceoModeEnabled: true });
          yield* lineWhere(ceo, briefsReady(1));
          assert.strictEqual((yield* ceo.act(input)).outcome, "pending");
          yield* TestClock.adjust("5 seconds");
          yield* deliverChanges;
          assert.deepStrictEqual(
            world.sent.map((sent) => sent.command.type),
            ["message.dispatch"],
          );
        }),
      ),
  );

  it.effect(
    "follows a settled thread's pull request: flagged once it shows as open, dropped once it merges, with no new run",
    () =>
      withCeoMode(
        [settledWithPullRequest(null)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          yield* open(ceo);
          const reasons = lineWhere(ceo, () => true).pipe(
            Effect.map((line) => line.cards.map((card) => card.reason)),
          );
          yield* deliverChanges;
          // Settled before its pull request synced; the last reply says nothing more is needed.
          assert.deepStrictEqual(yield* reasons, []);

          yield* world.update(settledWithPullRequest("open"));
          yield* deliverChanges;
          assert.deepStrictEqual(yield* reasons, ["settled_too_early"]);

          yield* world.update(settledWithPullRequest("merged"));
          yield* deliverChanges;
          assert.deepStrictEqual(yield* reasons, []);
        }),
        { replies: new Map([["pr", "All done."]]) },
      ),
  );

  it.effect(
    "brings a snoozed card back when its snooze ends, even if the thread's update arrived while the snooze was being sent",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, briefsReady(1));
          const wakes = DateTime.formatIso(DateTime.makeUnsafe(NOW_MS + 90_000));
          yield* ceo.act(tap(line, 0, { kind: "snooze", until: wakes }, "snooze-1"));
          yield* TestClock.adjust("5 seconds");
          yield* deliverChanges;
          const snoozed = yield* lineWhere(ceo, (next) =>
            next.notes.some((note) => note.kind === "sent"),
          );
          assert.deepStrictEqual(snoozed.cards, []);

          yield* TestClock.adjust("90 seconds");
          const woke = yield* lineWhere(ceo, () => true);
          assert.deepStrictEqual(
            woke.cards.map((card) => card.threadId),
            ["a"],
          );
        }),
        { sendDelay: "300 millis" },
      ),
  );

  it.effect(
    "sends a new subscriber the current line first, and never an empty one before the threads are read",
    () =>
      Effect.gen(function* () {
        const fullRead = yield* Deferred.make<void>();
        yield* withCeoMode(
          [finished("a", 1), finished("b", 2)],
          Effect.gen(function* () {
            const ceo = yield* CeoMode.CeoMode;
            // Someone opens CTO mode while it is still reading the threads for the first time.
            const opened = yield* ceo.subscribe.pipe(
              Stream.runHead,
              Effect.map(Option.getOrThrow),
              Effect.forkChild,
            );
            yield* deliverChanges;
            yield* Deferred.succeed(fullRead, undefined);
            const first = yield* Fiber.join(opened);
            if (first.kind !== "line") {
              throw new Error(`expected the line first, got the ${first.kind}`);
            }
            assert.deepStrictEqual(
              first.line.cards.map((card) => card.threadId),
              ["a", "b"],
            );

            // Once the line has settled, a later subscriber gets it first and the fleet right after.
            yield* lineWhere(ceo, briefsReady(2));
            const later = yield* ceo.subscribe.pipe(Stream.take(2), Stream.runCollect);
            assert.deepStrictEqual(
              Array.from(later, (item) => item.kind),
              ["line", "fleet"],
            );
          }),
          { fullRead },
        );
      }),
  );

  it.effect(
    "tells the apps when it can't read a card's question, and turns down what such a card can't do with the reason they show",
    () =>
      withCeoMode(
        [asking, opaque],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          yield* open(ceo);
          const line = yield* lineWhere(
            ceo,
            (next) => next.cards.length === 2 && next.cards.some((card) => card.question !== null),
          );
          assert.deepStrictEqual(
            line.cards.map((card) => [card.threadId, card.questionUnread]),
            [
              ["opaque", true],
              ["asking", false],
            ],
          );

          assert.deepStrictEqual(
            yield* ceo.act(tap(line, 0, { kind: "settle" }, "settle-opaque")),
            {
              outcome: "stale",
              reason: CEO_QUESTION_UNREAD_REASON,
            },
          );
          assert.deepStrictEqual(yield* ceo.act(tap(line, 0, { kind: "skip" }, "skip-opaque")), {
            outcome: "done",
          });
        }),
        { asked: new Map([[ASKED, askedView]]) },
      ),
  );

  it.effect(
    "sends the line again only when it changed, while the fleet still goes out every 30 seconds",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        yield* withCeoMode(
          [finished("a", 1), finished("b", 2)],
          Effect.gen(function* () {
            const ceo = yield* CeoMode.CeoMode;
            const world = yield* World;
            const received = yield* Queue.unbounded<CeoStreamItem>();
            yield* ceo.subscribe.pipe(
              Stream.runForEach((item) => Queue.offer(received, item)),
              Effect.forkScoped,
            );
            // The client is open while the briefs are written, so the line it holds changes.
            assert.strictEqual((yield* Queue.take(received)).kind, "line");
            yield* Deferred.succeed(gate, undefined);
            let written = false;
            while (!written) {
              const item = yield* Queue.take(received);
              written = item.kind === "line" && briefsReady(2)(item.line);
            }
            yield* Queue.clear(received);

            // Three ticks with nothing changed: a fleet on each, and no line.
            yield* TestClock.adjust("90 seconds");
            const kinds: Array<CeoStreamItem["kind"]> = [];
            while (kinds.filter((kind) => kind === "fleet").length < 3) {
              kinds.push((yield* Queue.take(received)).kind);
            }
            assert.deepStrictEqual([...new Set(kinds)], ["fleet"]);

            // A real change still goes out.
            yield* world.update(
              threadShell("b", {
                latestRunId: RunId.make("run:b2"),
                latestRunCompletedAt: minutesAgo(1),
              }),
            );
            yield* deliverChanges;
            let moved = false;
            while (!moved) {
              const item = yield* Queue.take(received);
              moved = item.kind === "line" && item.line.cards[0]?.threadId === "b";
            }
          }),
          { gate },
        );
      }),
  );

  it.effect(
    "moves a settled-too-early card behind the idle ones once its brief says to leave it settled",
    () =>
      withCeoMode(
        [finished("a", 1), kept, looked],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, briefsReady(3));
          assert.deepStrictEqual(
            line.cards.map((card) => [card.threadId, card.reason]),
            [
              ["a", "finished"],
              ["looked", "idle"],
              ["kept", "settled_too_early"],
            ],
          );
        }),
        { readAheadDepth: 3 },
      ),
  );

  it.effect(
    "moves such a card back as soon as it reads the stored brief, even for a client already open",
    () =>
      Effect.gen(function* () {
        const never = yield* Deferred.make<void>();
        const fullRead = yield* Deferred.make<void>();
        yield* withCeoMode(
          [finished("a", 1), kept, looked],
          Effect.gen(function* () {
            const store = yield* CeoStore.CeoStore;
            const stored: CeoBriefContent = {
              verdict: "settle",
              confidence: "high",
              headline: "Merged and released; nothing is left.",
              needs: "nothing",
              pendingQuestion: null,
              options: [leaveSettled],
              recommended: 0,
              spokenText: "Merged and released; nothing is left.",
              snoozeUntil: null,
              wakeReason: null,
              looseEnds: [],
              factsDigest: "",
              unverified: [],
            };
            yield* store.putBrief({
              ...stored,
              threadId: kept.id,
              briefKey: ceoBriefKey(kept),
              fromRunId: kept.latestRunId,
              writtenAt: DateTime.formatIso(minutesAgo(30)),
              writer: { kind: "test", modelSelection: null, durationMs: 1_000 },
            });
            // A server starting up with a client already open; the other briefs take a while.
            const ceo = yield* CeoMode.CeoMode;
            const received = yield* Queue.unbounded<CeoStreamItem>();
            yield* ceo.subscribe.pipe(
              Stream.runForEach((item) => Queue.offer(received, item)),
              Effect.forkScoped,
            );
            yield* deliverChanges;
            yield* Deferred.succeed(fullRead, undefined);
            let line: CeoLine | null = null;
            while (line === null) {
              const item = yield* Queue.take(received);
              if (item.kind === "line" && item.line.cards.length === 3) line = item.line;
            }
            assert.deepStrictEqual(
              line.cards.map((card) => [card.threadId, card.brief.status]),
              [
                ["a", "writing"],
                ["looked", "writing"],
                ["kept", "ready"],
              ],
            );
          }),
          { readAheadDepth: 3, gate: never, fullRead },
        );
      }),
  );
});

const LEAD = ThreadId.make("thread:lead");
const WORKER = ThreadId.make("thread:worker");
const REVIEWER = ThreadId.make("thread:reviewer");
const REVIEW_MODEL = createModelSelection(
  ProviderInstanceId.make("claudeAgent"),
  "claude-opus-5-5",
);

/** A factory project led by `LEAD` whose split of `keys` waits on the user. */
const proposedProject = Effect.fn("test.proposedProject")(function* (
  keys: ReadonlyArray<string>,
  lead: ThreadId = LEAD,
  summary?: string,
) {
  const factory = yield* Factory;
  const project = yield* factory.createProject({
    title: "Billing revamp",
    document: { kind: "file", location: "/docs/billing.md" },
    projectId: HOME_PROJECT,
  });
  yield* factory.setLeadThread(project.id, lead);
  const proposed = yield* factory.proposeTasks(
    { threadId: lead },
    {
      tasks: keys.map((key) => ({
        key,
        title: `Do ${key}`,
        kind: "feature" as const,
        complexity: "normal" as const,
        brief: `Brief for ${key}`,
      })),
      ...(summary === undefined ? {} : { summary }),
    },
  );
  if (proposed.askId === null) return yield* Effect.die("a split always opens its approval");
  return {
    projectId: project.id,
    askId: proposed.askId,
    taskIds: proposed.tasks.map((task) => task.id),
  };
});

const runningProject = Effect.fn("test.runningProject")(function* (
  keys: ReadonlyArray<string>,
  mode: "start" | "start_full_stop" = "start",
  lead: ThreadId = LEAD,
) {
  const factory = yield* Factory;
  const project = yield* proposedProject(keys, lead);
  yield* factory.answerAsk({ askId: project.askId, optionKey: mode });
  return project;
});

/** A queued task through its pull request, green checks and an approving review. */
const approvedTask = Effect.fn("test.approvedTask")(function* (
  taskId: FactoryTaskId,
  worker: ThreadId = WORKER,
  reviewer: ThreadId = REVIEWER,
) {
  const factory = yield* Factory;
  yield* factory.startAttempt(taskId, { threadId: worker, model: FACTORY_WORKER });
  yield* factory.submitResult(
    { threadId: worker },
    { pullRequestUrl: "https://example.test/pr/7", headSha: "abc123", summary: "Did it." },
  );
  yield* factory.transitionTask(taskId, "in_review");
  yield* factory.startReview(taskId, { threadId: reviewer, model: REVIEW_MODEL });
  yield* factory.recordVerdict({ threadId: reviewer }, { verdict: "approve", reasons: "ok" });
});

const factoryCardsOf = (line: CeoLine) => line.factory ?? [];

const factoryTap = (
  card: CeoFactoryCard,
  action: CeoFactoryActInput["action"],
  clientActionId: string,
): CeoFactoryActInput => ({
  askId: card.askId,
  cardKey: card.cardKey,
  action,
  via: "tap",
  source: "web",
  clientActionId,
});

/** The factory card for `askId` once the line shows it. */
const factoryCardWhere = (ceo: CeoMode.CeoMode["Service"], askId: FactoryAskId) =>
  deliverChanges.pipe(
    Effect.andThen(
      lineWhere(ceo, (line) => factoryCardsOf(line).some((card) => card.askId === askId)),
    ),
    Effect.map((line) => factoryCardsOf(line).find((card) => card.askId === askId)!),
  );

/** Lets an answer's undo window pass and the factory's events reach CTO mode. */
const commitAnswers = TestClock.adjust("6 seconds").pipe(Effect.andThen(deliverChanges));

const askOf = (askId: FactoryAskId, taskId: FactoryTaskId | null, projectId: FactoryProjectId) =>
  Effect.gen(function* () {
    const factory = yield* Factory;
    if (taskId !== null) {
      return (yield* factory.getTask({ taskId })).asks.find((ask) => ask.id === askId)!;
    }
    const snapshot = yield* factory.snapshot;
    return snapshot.asks.find((ask) => ask.id === askId && ask.projectId === projectId)!;
  });

describe("CeoMode factory cards", () => {
  it.effect(
    "puts a split approval ahead of stalled threads and starts the project once the answer commits",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const factory = yield* Factory;
          yield* open(ceo);
          const project = yield* proposedProject(
            ["schema", "api"],
            LEAD,
            "Covers invoices. Leaves out refunds. Adds a migration.",
          );
          const card = yield* factoryCardWhere(ceo, project.askId);
          assert.strictEqual(card.kind, "split_approval");
          assert.strictEqual(card.projectTitle, "Billing revamp");
          // The lead's summary shows above the tasks, not the ask body's own task list.
          assert.strictEqual(card.body, "Covers invoices. Leaves out refunds. Adds a migration.");
          assert.strictEqual(card.leadThreadId, LEAD);
          assert.deepStrictEqual(
            card.tasks.map((task) => [task.title, task.kind, task.model]),
            [
              ["Do schema", "feature", "deepseek-v4.1-flash"],
              ["Do api", "feature", "deepseek-v4.1-flash"],
            ],
          );
          assert.deepStrictEqual(
            card.options.map((option) => option.key),
            ["start", "start_full_stop", "redo", "cancel"],
          );
          assert.strictEqual(card.recommended, "start");
          const line = yield* lineWhere(ceo, (next) => next.cards.length === 1);
          assert.deepStrictEqual(ceoLineCards(line).map(ceoCardId), [project.askId, "a"]);
          assert.strictEqual(line.toGo, 2);

          const result = yield* ceo.factoryAct(
            factoryTap(card, { kind: "option", key: "start_full_stop" }, "split-1"),
          );
          assert.strictEqual(result.outcome, "pending");
          const held = yield* lineWhere(ceo, (next) => next.pending.length === 1);
          assert.deepStrictEqual(factoryCardsOf(held), []);
          assert.deepStrictEqual(
            held.pending.map((pending) => [pending.askId, pending.threadId, pending.summary]),
            [[project.askId, LEAD, "Start as full stop"]],
          );
          // Nothing reaches the factory inside the undo window.
          assert.strictEqual(
            (yield* factory.getProject(project.projectId)).state,
            "awaiting_split_approval",
          );

          yield* commitAnswers;
          const after = yield* lineWhere(
            ceo,
            (next) =>
              next.pending.length === 0 &&
              next.notes.some((note) => note.askId === project.askId && note.kind === "sent"),
          );
          assert.deepStrictEqual(factoryCardsOf(after), []);
          assert.strictEqual(after.toGo, 1);
          const started = yield* factory.getProject(project.projectId);
          assert.strictEqual(started.state, "running");
          assert.strictEqual(started.mergeMode, "full_stop");
        }),
        { factory: true },
      ),
  );

  it.effect(
    "leaves threads the factory started to its own cards, unless one waits on a prompt",
    () =>
      withCeoMode(
        [
          finished("factory-project:billing:lead", 1),
          finished("factory-task:export:worker:1", 2),
          threadShell("factory-task:import:worker:1", {
            status: "waiting",
            activityRunStatus: "waiting",
            activeRunId: RunId.make("run:factory-approval"),
            latestRunCompletedAt: null,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("request:factory-approval"),
              kind: "command",
              createdAt: minutesAgo(4),
            },
          }),
          finished("a", 3),
        ],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          yield* open(ceo);
          const line = yield* lineWhere(ceo, (next) =>
            ceoLineCards(next).some((card) => ceoCardId(card) === "a"),
          );
          // Only the user can answer the prompt, and the engine sees that thread as running.
          assert.deepStrictEqual(ceoLineCards(line).map(ceoCardId).toSorted(), [
            "a",
            "factory-task:import:worker:1",
          ]);
        }),
        { factory: true },
      ),
  );

  it.effect("takes a typed answer to a decision and drops a card the factory withdraws", () =>
    withCeoMode(
      [],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const factory = yield* Factory;
        yield* open(ceo);
        const project = yield* runningProject(["schema"]);
        const taskId = project.taskIds[0]!;
        const decision = yield* factory.openAsk({
          projectId: project.projectId,
          taskId,
          kind: "decision",
          title: "Which date format do invoices use?",
          body: "The doc says both ISO and US dates.",
          options: [
            { key: "iso", label: "Use ISO dates" },
            { key: "us", label: "Use US dates" },
          ],
          recommended: "iso",
        });
        const card = yield* factoryCardWhere(ceo, decision.id);
        assert.strictEqual(card.taskTitle, "Do schema");
        assert.strictEqual(card.acceptsText, true);
        assert.deepStrictEqual(
          card.options.map((option) => option.outsideEffect),
          [null, null],
        );
        const typed = yield* ceo.factoryAct(
          factoryTap(card, { kind: "reply", text: "ISO, but show US dates in emails" }, "typed-1"),
        );
        assert.strictEqual(typed.outcome, "pending");
        yield* commitAnswers;
        const answered = yield* askOf(decision.id, taskId, project.projectId);
        assert.strictEqual(answered.status, "answered");
        assert.deepStrictEqual(
          [answered.answer?.optionKey, answered.answer?.text, answered.answer?.by],
          [null, "ISO, but show US dates in emails", "user"],
        );

        const second = yield* factory.openAsk({
          projectId: project.projectId,
          taskId: null,
          kind: "decision",
          title: "Keep the old export?",
          body: "Nothing reads it.",
          options: [
            { key: "keep", label: "Keep it" },
            { key: "drop", label: "Drop it" },
          ],
          recommended: null,
        });
        yield* factoryCardWhere(ceo, second.id);
        yield* factory.withdrawAsk(second.id);
        yield* deliverChanges;
        const gone = yield* lineWhere(ceo, (next) => factoryCardsOf(next).length === 0);
        assert.strictEqual(gone.toGo, 0);
      }),
      { factory: true },
    ),
  );

  it.effect(
    "answers an approval, holds then merges a pull request, and picks a failed proof's option",
    () =>
      withCeoMode(
        [],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const factory = yield* Factory;
          yield* open(ceo);

          const fullStop = yield* runningProject(["export"], "start_full_stop");
          const mergeTask = fullStop.taskIds[0]!;
          yield* approvedTask(mergeTask);
          yield* factory.transitionTask(mergeTask, "awaiting_merge");
          const mergeAsk = (yield* factory.getTask({ taskId: mergeTask })).asks.find(
            (ask) => ask.kind === "merge" && ask.status === "open",
          )!;
          const mergeCard = yield* factoryCardWhere(ceo, mergeAsk.id);
          assert.strictEqual(mergeCard.pullRequestUrl, "https://example.test/pr/7");
          assert.deepStrictEqual(
            mergeCard.options.map((option) => option.key),
            ["merge", "hold"],
          );
          yield* ceo.factoryAct(factoryTap(mergeCard, { kind: "option", key: "hold" }, "hold-1"));
          yield* commitAnswers;
          yield* lineWhere(ceo, (next) => factoryCardsOf(next).length === 0);
          assert.strictEqual(
            (yield* factory.getTask({ taskId: mergeTask })).task.state,
            "awaiting_merge",
          );
          // The way back from hold: the card returns, and this time it merges.
          yield* factory.reopenAsk({ askId: mergeAsk.id });
          const reopened = yield* factoryCardWhere(ceo, mergeAsk.id);
          yield* ceo.factoryAct(factoryTap(reopened, { kind: "option", key: "merge" }, "merge-1"));
          yield* commitAnswers;
          assert.strictEqual((yield* factory.getTask({ taskId: mergeTask })).task.state, "merging");

          const approval = yield* factory.openAsk({
            projectId: fullStop.projectId,
            taskId: null,
            kind: "approval",
            title: "Post the release note as you?",
            body: "Posts “Billing v2 is live” to #general.",
            options: [],
            recommended: null,
          });
          const approvalCard = yield* factoryCardWhere(ceo, approval.id);
          assert.deepStrictEqual(
            approvalCard.options.map((option) => [option.key, option.outsideEffect !== null]),
            [
              ["approve", true],
              ["deny", true],
            ],
          );
          yield* ceo.factoryAct(
            factoryTap(approvalCard, { kind: "option", key: "approve" }, "approve-1"),
          );
          yield* commitAnswers;
          assert.strictEqual(
            (yield* askOf(approval.id, null, fullStop.projectId)).answer?.optionKey,
            "approve",
          );

          const fullSend = yield* runningProject(
            ["ledger"],
            "start",
            ThreadId.make("thread:lead-2"),
          );
          const proofTask = fullSend.taskIds[0]!;
          yield* approvedTask(
            proofTask,
            ThreadId.make("thread:worker-2"),
            ThreadId.make("thread:reviewer-2"),
          );
          yield* factory.transitionTask(proofTask, "merging");
          yield* factory.recordMerge(proofTask, "f00dcafe");
          yield* factory.startReview(proofTask, { threadId: REVIEWER, model: REVIEW_MODEL });
          yield* factory.recordVerdict(
            { threadId: REVIEWER },
            { verdict: "changes_requested", reasons: "The ledger total is off by one cent." },
          );
          const proofAsk = (yield* factory.getTask({ taskId: proofTask })).asks.find(
            (ask) => ask.kind === "failed_proof",
          )!;
          const proofCard = yield* factoryCardWhere(ceo, proofAsk.id);
          assert.strictEqual(proofCard.body, "The ledger total is off by one cent.");
          assert.strictEqual(proofCard.acceptsText, false);
          const typed = yield* ceo.factoryAct(
            factoryTap(proofCard, { kind: "reply", text: "just retry" }, "proof-typed"),
          );
          assert.strictEqual(typed.outcome, "stale");
          yield* ceo.factoryAct(
            factoryTap(proofCard, { kind: "option", key: "investigate" }, "proof-1"),
          );
          yield* commitAnswers;
          assert.strictEqual(
            (yield* askOf(proofAsk.id, proofTask, fullSend.projectId)).answer?.optionKey,
            "investigate",
          );
        }),
        { factory: true },
      ),
  );

  it.effect(
    "orders approvals first and other asks among waiting threads by age, and sends a skip to the back",
    () =>
      withCeoMode(
        [asking, finished("done", 2)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const factory = yield* Factory;
          yield* open(ceo);
          const project = yield* runningProject(["schema"]);
          const decision = yield* factory.openAsk({
            projectId: project.projectId,
            taskId: null,
            kind: "decision",
            title: "Which currency first?",
            body: "",
            options: [
              { key: "usd", label: "Start with dollars" },
              { key: "eur", label: "Start with euros" },
            ],
            recommended: null,
          });
          yield* TestClock.adjust("1 minute");
          const approval = yield* factory.openAsk({
            projectId: project.projectId,
            taskId: null,
            kind: "approval",
            title: "Create the payments key?",
            body: "Creates a live key in the payments dashboard.",
            options: [],
            recommended: null,
          });
          yield* factoryCardWhere(ceo, approval.id);
          const line = yield* lineWhere(
            ceo,
            (next) => factoryCardsOf(next).length === 2 && next.cards.length === 2,
          );
          // The asking thread waited five minutes, longer than the decision.
          assert.deepStrictEqual(ceoLineCards(line).map(ceoCardId), [
            approval.id,
            "asking",
            decision.id,
            "done",
          ]);

          const approvalCard = factoryCardsOf(line).find((card) => card.askId === approval.id)!;
          assert.deepStrictEqual(
            yield* ceo.factoryAct(factoryTap(approvalCard, { kind: "skip" }, "skip-1")),
            { outcome: "done" },
          );
          const skipped = yield* lineWhere(ceo, (next) =>
            factoryCardsOf(next).some((card) => card.skipped),
          );
          assert.deepStrictEqual(ceoLineCards(skipped).map(ceoCardId), [
            "asking",
            decision.id,
            "done",
            approval.id,
          ]);

          // A paused project's cards wait off the line until it resumes.
          yield* factory.setProjectState({ projectId: project.projectId, action: "pause" });
          yield* deliverChanges;
          yield* lineWhere(ceo, (next) => factoryCardsOf(next).length === 0);
          yield* factory.setProjectState({ projectId: project.projectId, action: "resume" });
          yield* deliverChanges;
          yield* lineWhere(ceo, (next) => factoryCardsOf(next).length === 2);
        }),
        { factory: true },
      ),
  );

  it.effect(
    "keeps a thread the user rechecked first, then merges a new decision with waiting threads by age",
    () =>
      withCeoMode(
        [asking, finished("done", 2)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const factory = yield* Factory;
          yield* open(ceo);
          const before = yield* lineWhere(ceo, briefsReady(2));
          const project = yield* runningProject(["schema"]);
          const decision = yield* factory.openAsk({
            projectId: project.projectId,
            taskId: null,
            kind: "decision",
            title: "Which currency first?",
            body: "",
            options: [
              { key: "usd", label: "Start with dollars" },
              { key: "eur", label: "Start with euros" },
            ],
            recommended: null,
          });
          yield* factoryCardWhere(ceo, decision.id);
          const done = before.cards.findIndex((card) => card.threadId === "done");
          yield* ceo.act(tap(before, done, { kind: "refresh" }, "recheck-done"));
          yield* deliverChanges;
          const line = yield* lineWhere(
            ceo,
            (next) => next.cards[0]?.threadId === "done" && factoryCardsOf(next).length === 1,
          );
          // The asking thread has waited longer than the minute-old decision.
          assert.deepStrictEqual(ceoLineCards(line).map(ceoCardId), [
            "done",
            "asking",
            decision.id,
          ]);
        }),
        { factory: true },
      ),
  );

  it.effect("undoes an answer inside its window and refuses one on a card that changed", () =>
    withCeoMode(
      [],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const factory = yield* Factory;
        yield* open(ceo);
        const project = yield* proposedProject(["schema"]);
        const card = yield* factoryCardWhere(ceo, project.askId);
        const result = yield* ceo.factoryAct(
          factoryTap(card, { kind: "option", key: "cancel" }, "cancel-1"),
        );
        assert.strictEqual(result.outcome, "pending");
        if (result.outcome !== "pending") return;
        assert.deepStrictEqual(yield* ceo.undo({ actionId: result.actionId }), {
          outcome: "undone",
        });
        yield* commitAnswers;
        const back = yield* lineWhere(ceo, (next) => factoryCardsOf(next).length === 1);
        assert.ok(
          back.notes.some((note) => note.askId === project.askId && note.kind === "undone"),
        );
        assert.strictEqual(
          (yield* factory.getProject(project.projectId)).state,
          "awaiting_split_approval",
        );

        const stale = yield* ceo.factoryAct({
          ...factoryTap(card, { kind: "option", key: "start" }, "start-old"),
          cardKey: `${card.askId}|2026-01-01T00:00:00.000Z`,
        });
        assert.strictEqual(stale.outcome, "stale");
        const missing = yield* ceo.factoryAct(
          factoryTap(card, { kind: "option", key: "ship" }, "start-missing"),
        );
        assert.strictEqual(missing.outcome, "stale");
      }),
      { factory: true },
    ),
  );

  it.effect(
    "drops an answer whose ask was answered and reopened elsewhere inside its undo window",
    () =>
      withCeoMode(
        [],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const factory = yield* Factory;
          yield* open(ceo);
          const project = yield* runningProject(["export"], "start_full_stop");
          const taskId = project.taskIds[0]!;
          yield* approvedTask(taskId);
          yield* factory.transitionTask(taskId, "awaiting_merge");
          const mergeAsk = (yield* factory.getTask({ taskId })).asks.find(
            (ask) => ask.kind === "merge" && ask.status === "open",
          )!;
          const card = yield* factoryCardWhere(ceo, mergeAsk.id);
          const result = yield* ceo.factoryAct(
            factoryTap(card, { kind: "option", key: "merge" }, "merge-late"),
          );
          assert.strictEqual(result.outcome, "pending");

          // Another device holds the merge, then brings the card back, before the window ends.
          yield* TestClock.adjust("1 second");
          yield* factory.answerAsk({ askId: mergeAsk.id, optionKey: "hold" });
          yield* TestClock.adjust("1 second");
          yield* factory.reopenAsk({ askId: mergeAsk.id });
          yield* commitAnswers;

          assert.strictEqual((yield* factory.getTask({ taskId })).task.state, "awaiting_merge");
          const reopened = yield* askOf(mergeAsk.id, taskId, project.projectId);
          assert.strictEqual(reopened.status, "open");
          const line = yield* lineWhere(ceo, (next) =>
            factoryCardsOf(next).some((shown) => shown.askId === mergeAsk.id),
          );
          assert.ok(
            line.notes.some(
              (shown) => shown.actionId === "ceo-merge-late" && shown.kind === "stale",
            ),
          );
          assert.deepStrictEqual(line.pending, []);
        }),
        { factory: true },
      ),
  );

  it.effect("follows the factory switch at once, dropping an answer still in its undo window", () =>
    withCeoMode(
      [],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        const factory = yield* Factory;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* open(ceo);
        const project = yield* proposedProject(["schema"]);
        const card = yield* factoryCardWhere(ceo, project.askId);
        const result = yield* ceo.factoryAct(
          factoryTap(card, { kind: "option", key: "start" }, "start-off"),
        );
        assert.strictEqual(result.outcome, "pending");

        yield* settings.updateSettings({ factory: { enabled: false } });
        yield* deliverChanges;
        const off = yield* lineWhere(
          ceo,
          (next) => factoryCardsOf(next).length === 0 && next.pending.length === 0,
        );
        assert.ok(
          off.notes.some(
            (shown) =>
              shown.actionId === "ceo-start-off" &&
              shown.kind === "stale" &&
              shown.text.includes("the factory is off"),
          ),
        );

        yield* settings.updateSettings({ factory: { enabled: true } });
        yield* deliverChanges;
        yield* lineWhere(ceo, (next) => factoryCardsOf(next).length === 1);
        yield* commitAnswers;
        assert.strictEqual(
          (yield* factory.getProject(project.projectId)).state,
          "awaiting_split_approval",
        );
      }),
      { factory: true },
    ),
  );

  it.effect("shows no factory cards while the factory is off", () =>
    withCeoMode(
      [finished("a", 1)],
      Effect.gen(function* () {
        const ceo = yield* CeoMode.CeoMode;
        yield* open(ceo);
        const line = yield* lineWhere(ceo, (next) => next.cards.length === 1);
        assert.strictEqual(line.factory, undefined);
        assert.strictEqual(line.toGo, 1);
      }),
    ),
  );
});
