import {
  type CeoActInput,
  type CeoBriefContent,
  type CeoFleetStats,
  type CeoLine,
  type CeoStreamItem,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
  RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as NextStepOffers from "../persistence/NextStepOffers.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BriefWriter from "./BriefWriter.ts";
import * as CeoMode from "./CeoMode.ts";
import * as CeoStore from "./CeoStore.ts";
import * as CeoThreadSource from "./CeoThreadSource.ts";
import { HOME_PROJECT, minutesAgo, NOW_MS, runningShell, threadShell } from "./testkit.ts";

const MINUTE = 60_000;

interface Sent {
  readonly command: OrchestrationV2Command;
  readonly source: "web" | "mobile";
}

/** The threads CEO mode reads, what it sent into them, and the briefs it asked for. */
class World extends Context.Service<
  World,
  {
    readonly shells: Map<ThreadId, OrchestrationV2ThreadShell>;
    readonly sent: Array<Sent>;
    readonly briefRequests: Array<BriefWriter.BriefRequest>;
    /** Each brief request as its write starts, for a test to wait on. */
    readonly requests: Queue.Queue<BriefWriter.BriefRequest>;
    readonly changes: Queue.Queue<CeoThreadSource.CeoThreadChange>;
    /** Replaces a thread's shell and tells CEO mode, as the orchestrator's events do. */
    readonly update: (shell: OrchestrationV2ThreadShell) => Effect.Effect<void>;
  }
>()("t3/ceoMode/CeoMode.test/World") {}

/** The fake world, and the thread source CEO mode reads it through. */
const layerWorld = (
  initial: ReadonlyArray<OrchestrationV2ThreadShell>,
  replies: ReadonlyMap<string, string>,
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
        const status = shell.status === "running" ? ("running" as const) : ("completed" as const);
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
      const world = World.of({ shells, sent: [], briefRequests: [], requests, changes, update });

      // What the orchestrator does with each command CEO mode sends.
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

      const source = CeoThreadSource.CeoThreadSource.of({
        shells: (threadIds) =>
          Effect.sync(() =>
            threadIds === undefined
              ? [...shells.values()]
              : threadIds.flatMap((threadId) => {
                  const shell = shells.get(threadId);
                  return shell === undefined ? [] : [shell];
                }),
          ),
        changes: Stream.fromQueue(changes),
        runs: (threadId) => Effect.sync(() => runs.get(threadId) ?? []),
        request: () => Effect.succeed({ pending: false, live: false, item: null, questions: null }),
        lastReply: (threadId) => Effect.sync(() => replies.get(threadId)),
        send: (command, from) =>
          Effect.sync(() => world.sent.push({ command, source: from })).pipe(
            Effect.andThen(apply(command)),
            Effect.as("sent" as const),
          ),
        limits: Effect.succeed({ providers: [], limitSources: [] }),
      });
      return Context.make(World, world).pipe(Context.add(CeoThreadSource.CeoThreadSource, source));
    }),
  );

/** Two options, or five for a thread titled "Thread chatty", one more than a card allows. */
function briefFor(request: BriefWriter.BriefRequest): CeoBriefContent {
  const options = [
    { label: "Ship it", messageToThread: "ship it", after: "keep" as const, snoozeUntil: null },
    { label: "Not now", messageToThread: null, after: "keep" as const, snoozeUntil: null },
  ];
  return {
    verdict: "decide",
    confidence: "high",
    headline: `${request.thread.title} is ready to ship.`,
    needs: "Pick the next step.",
    pendingQuestion: null,
    options:
      request.thread.title === "Thread chatty" ? [...options, ...options, options[0]!] : options,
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
 * A writer that answers at once, or, given a gate, only once the gate opens. Its first
 * `fallbacks` answers are the quick summary standing in, as the agent writer's are when it fails.
 */
const layerWriter = (gate: Deferred.Deferred<void> | undefined, fallbacks = 0) =>
  Layer.effect(
    BriefWriter.BriefWriter,
    Effect.gen(function* () {
      const world = yield* World;
      return BriefWriter.BriefWriter.of({
        write: (request) =>
          Effect.sync(() => world.briefRequests.push(request)).pipe(
            Effect.andThen(Queue.offer(world.requests, request)),
            Effect.andThen(gate === undefined ? Effect.void : Deferred.await(gate)),
            // Counted once this request is recorded, so each write gets its own answer.
            Effect.andThen(
              Effect.sync(() => ({
                content: briefFor(request),
                writerKind: "test",
                modelSelection: request.modelSelection,
                ...(world.briefRequests.length <= fallbacks
                  ? { fallback: { reason: "timed_out" as const } }
                  : {}),
              })),
            ),
          ),
      });
    }),
  );

function layerCeoMode(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  options: {
    readonly replies?: ReadonlyMap<string, string>;
    readonly enabled?: boolean;
    readonly readAheadDepth?: number;
    readonly gate?: Deferred.Deferred<void>;
    readonly fallbacks?: number;
  } = {},
) {
  return CeoMode.layer.pipe(
    Layer.provide(layerWriter(options.gate, options.fallbacks)),
    Layer.provideMerge(
      Layer.mergeAll(
        CeoStore.layer,
        NextStepOffers.layer,
        layerWorld(threads, options.replies ?? new Map()),
      ),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        ceoModeEnabled: options.enabled ?? true,
        ceoReadAheadDepth: options.readAheadDepth ?? 2,
      }),
    ),
    Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );
}

/** Runs `test` against CEO mode started at `NOW_MS` with these threads. */
const withCeoMode = <A, E>(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  test: Effect.Effect<
    A,
    E,
    CeoMode.CeoMode | World | CeoStore.CeoStore | NextStepOffers.NextStepOfferLog | Scope.Scope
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

/** The line once it meets `ready`, waiting for CEO mode to get there. */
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

/** Keeps CEO mode open, as a client showing it does. */
const open = (ceo: CeoMode.CeoMode["Service"]) =>
  ceo.subscribe.pipe(Stream.runDrain, Effect.forkScoped);

/** Lets CEO mode take in thread changes, which it reads in short batches. */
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

describe("CeoMode", () => {
  it.effect(
    "writes briefs for the front of the line before anyone opens CEO mode, and writes one again only when its thread gets a new run",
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
    "shows a fallback brief without keeping it, and tries the writer again after 10 minutes",
    () =>
      withCeoMode(
        [finished("a", 1)],
        Effect.gen(function* () {
          const ceo = yield* CeoMode.CeoMode;
          const world = yield* World;
          const store = yield* CeoStore.CeoStore;
          yield* open(ceo);
          const first = yield* lineWhere(ceo, briefsReady(1));
          const card = first.cards[0]!;
          assert.deepStrictEqual(
            card.brief.status === "ready" ? card.brief.brief.writer.fallback : undefined,
            { reason: "timed_out" },
          );
          // Shown, but not stored, so a restart doesn't keep it either.
          assert.isTrue(Option.isNone(yield* store.getBrief(card.threadId, card.briefKey)));

          yield* TestClock.adjust("9 minutes");
          assert.strictEqual(world.briefRequests.length, 1);
          yield* TestClock.adjust("1 minute");
          const retried = yield* lineWhere(
            ceo,
            (line) =>
              line.cards[0]?.brief.status === "ready" &&
              line.cards[0].brief.brief.writer.fallback === undefined,
          );
          assert.strictEqual(world.briefRequests.length, 2);
          assert.strictEqual(retried.cards[0]?.briefKey, card.briefKey);
          assert.isTrue(Option.isSome(yield* store.getBrief(card.threadId, card.briefKey)));
        }),
        { readAheadDepth: 1, fallbacks: 1 },
      ),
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
          assert.strictEqual(result.outcome, "pending");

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
});
