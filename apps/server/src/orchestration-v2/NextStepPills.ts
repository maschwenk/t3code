import {
  isDelegatedAppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { NextStepOffer, NextStepPill } from "@t3tools/contracts/nextSteps";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { defaultNextStepPillsModelSelection } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as NextStepOffers from "../persistence/NextStepOffers.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  cleanNextStepPills,
  EARLIER_RUNS,
  nextStepsOutcome,
  nextStepsRequestOrigin,
  nextStepsSubject,
} from "./nextStepsSubject.ts";
import { nextStepProfilePath } from "./NextStepProfile.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

/**
 * Past this, only Settle and Snooze show. Starting the CLI and asking Sonnet usually takes about 4
 * seconds and rarely over 8; the rest is room for a slow provider, since late pills beat none.
 * Alerts wait for pills on their own, shorter clock.
 */
const GENERATION_TIMEOUT = "30 seconds";
const EXAMPLES = 10;
const REMEMBERED_THREADS = 200;
/** A sent message this far from every pill, as a share of its length, was typed, not a pill. */
const TYPED_EDIT_RATIO = 0.5;
const COMPARED_LENGTH = 600;

const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/** Edit distance between two texts as a share of the longer one: 0 is identical, 1 shares nothing. */
function editRatio(a: string, b: string): number {
  const left = normalize(a).slice(0, COMPARED_LENGTH);
  const right = normalize(b).slice(0, COMPARED_LENGTH);
  const longest = Math.max(left.length, right.length);
  if (longest === 0) return 0;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1);
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution);
    }
    previous = current;
  }
  return (previous[right.length] ?? longest) / longest;
}

/** Whether the user's message was one of the pills, maybe edited, or something they typed. */
export function nextStepOutcomeForMessage(
  pills: ReadonlyArray<NextStepPill>,
  text: string,
): NextStepOffers.NextStepOutcome {
  let best: { readonly index: number; readonly ratio: number } | null = null;
  for (const [index, pill] of pills.entries()) {
    const ratio = editRatio(pill.message, text);
    if (best === null || ratio < best.ratio) best = { index, ratio };
  }
  return best !== null && best.ratio <= TYPED_EDIT_RATIO
    ? { kind: "pill", pillIndex: best.index, text, editRatio: Math.round(best.ratio * 1000) / 1000 }
    : { kind: "typed", text };
}

/** The thread's newest run that actually ran; a message promoted to steer leaves a run that never did. */
export function latestRanRun<
  Run extends Pick<OrchestrationV2Run, "ordinal" | "status" | "startedAt">,
>(runs: ReadonlyArray<Run>): Run | undefined {
  return runs
    .filter((run) => !(run.status === "cancelled" && run.startedAt === null))
    .reduce<Run | undefined>(
      (found, run) => (found === undefined || run.ordinal > found.ordinal ? run : found),
      undefined,
    );
}

export class NextStepPills extends Context.Service<
  NextStepPills,
  {
    /**
     * The pills for the thread's latest ended run. Subscribing is opening the thread: runs the
     * user did not start get their pills only then or when they alert, so a quiet check-in every
     * few minutes costs nothing.
     */
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<NextStepOffer>;
    /**
     * Starts the pills for a run that is about to alert the user, even one they did not start, so
     * the alert can offer them as buttons.
     */
    readonly prepare: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
    /** The run's pills once they are ready; none when pills are off or `timeout` passes first. */
    readonly awaitPills: (
      threadId: ThreadId,
      runId: RunId,
      timeout: Duration.Input,
    ) => Effect.Effect<ReadonlyArray<NextStepPill>>;
    /** The pill at `index` while `runId` is still the run it follows; a tap on an old one does nothing. */
    readonly currentPill: (
      threadId: ThreadId,
      runId: RunId,
      index: number,
    ) => Effect.Effect<NextStepPill | undefined>;
  }
>()("t3/orchestration-v2/NextStepPills") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const offerLog = yield* NextStepOffers.NextStepOfferLog;
  const fileSystem = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const offers = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, NonNullable<NextStepOffer>>>(
    new Map(),
  );
  const generating = new Set<RunId>();
  // A run reports its end more than once; each is looked at once.
  const endedRuns = new Set<RunId>();

  const publish = (threadId: ThreadId, offer: NonNullable<NextStepOffer>) =>
    SubscriptionRef.update(offers, (current) => {
      const next = new Map(current);
      next.delete(threadId);
      next.set(threadId, offer);
      if (next.size > REMEMBERED_THREADS) {
        const oldest = next.keys().next().value;
        if (oldest !== undefined) next.delete(oldest);
      }
      return next;
    });

  const readProfile = fileSystem.readFileString(nextStepProfilePath()).pipe(
    Effect.map((text) => text.trim() || null),
    Effect.orElseSucceed(() => null),
  );

  /** The thread and its latest run, when that run ended and pills may follow it. */
  const eligible = Effect.fn("NextStepPills.eligible")(function* (threadId: ThreadId) {
    const settings = yield* serverSettings.getSettings;
    if (!settings.promptSuggestionsEnabled) return null;
    const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: EARLIER_RUNS + 2,
    });
    // Threads another agent drives have no one to tap a pill.
    if (thread.deletedAt !== null || isDelegatedAppThread(thread)) return null;
    const run = latestRanRun(runs);
    if (run === undefined || nextStepsOutcome(run) === null) return null;
    return { settings, thread, runs, run };
  });

  const runError = Effect.fn("NextStepPills.runError")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunId: runId,
    });
    const failure = turnItems.findLast((item) => item.type === "error");
    return failure?.type === "error" ? failure.failure.message : null;
  });

  const generate = Effect.fn("NextStepPills.generate")(
    function* (threadId: ThreadId, runId: RunId) {
      const target = yield* eligible(threadId);
      if (target === null || target.run.id !== runId) return;
      const stored = yield* offerLog.get(runId);
      if (Option.isSome(stored)) {
        yield* publish(threadId, { runId, status: "ready", pills: stored.value.pills });
        return;
      }
      const { settings, thread, runs, run } = target;
      const earlierRunIds = runs
        .filter((candidate) => candidate.ordinal < run.ordinal)
        .toSorted((a, b) => b.ordinal - a.ordinal)
        .slice(0, EARLIER_RUNS)
        .map((candidate) => candidate.id);
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId, ...earlierRunIds],
      });
      const subject = nextStepsSubject({
        run,
        title: thread.title,
        messages,
        earlierRunIds,
        error: run.status === "failed" ? yield* runError(threadId, runId) : null,
      });
      const project = yield* projects.get(thread.projectId);
      if (subject === null || Option.isNone(project)) {
        yield* publish(threadId, { runId, status: "ready", pills: [] });
        return;
      }
      yield* publish(threadId, { runId, status: "pending", pills: [] });
      const now = yield* DateTime.now;
      const modelSelection =
        settings.nextStepPillsModelSelection ?? defaultNextStepPillsModelSelection(settings);
      const examples = yield* offerLog.examples({
        projectId: thread.projectId,
        before: now,
        limit: EXAMPLES,
      });
      const profile = yield* readProfile;
      const startedAt = yield* DateTime.now;
      const exit = yield* textGeneration
        .suggestNextPrompt({
          cwd: thread.worktreePath ?? project.value.workspaceRoot,
          ...subject,
          examples,
          profile,
          modelSelection,
        })
        .pipe(Effect.timeout(GENERATION_TIMEOUT), Effect.exit);
      const endedAt = yield* DateTime.now;
      const pills = Exit.isSuccess(exit) ? cleanNextStepPills(exit.value.pills) : [];
      const error = Exit.isSuccess(exit) ? null : Cause.pretty(exit.cause).slice(0, 2_000);
      yield* offerLog.record({
        runId,
        threadId,
        projectId: thread.projectId,
        threadTitle: thread.title,
        createdAt: DateTime.formatIso(endedAt),
        status: error === null ? "ready" : "failed",
        pills,
        modelSelection,
        durationMs: DateTime.toEpochMillis(endedAt) - DateTime.toEpochMillis(startedAt),
        error,
      });
      yield* publish(threadId, { runId, status: "ready", pills });
      yield* Effect.logInfo("next-step pills offered", {
        threadId,
        runId,
        pills: pills.length,
        failed: error !== null,
      });
    },
    (effect, threadId, runId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("next-step pills failed", { threadId, runId, cause }).pipe(
                Effect.andThen(publish(threadId, { runId, status: "ready", pills: [] })),
              ),
        ),
      ),
  );

  /** Generates once per run, however many clients or completion events ask. */
  const ensure = (threadId: ThreadId, runId: RunId) =>
    Effect.suspend(() => {
      if (generating.has(runId)) return Effect.void;
      generating.add(runId);
      return generate(threadId, runId).pipe(
        Effect.ensuring(Effect.sync(() => generating.delete(runId))),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  const onRunEnded = Effect.fn("NextStepPills.onRunEnded")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    if (nextStepsOutcome(run) === null || endedRuns.has(run.id)) return;
    endedRuns.add(run.id);
    if (endedRuns.size > REMEMBERED_THREADS) {
      const oldest = endedRuns.values().next().value;
      if (oldest !== undefined) endedRuns.delete(oldest);
    }
    const settings = yield* serverSettings.getSettings;
    if (!settings.promptSuggestionsEnabled) return;
    const start = (yield* projections.getMessagesById(threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    // Scheduled and automated runs wait until the user opens the thread or the run alerts.
    if (start === undefined || nextStepsRequestOrigin(start) !== "user") return;
    yield* ensure(threadId, run.id);
  });

  const recordOutcome = Effect.fn("NextStepPills.recordOutcome")(function* (
    threadId: ThreadId,
    outcome: (pills: ReadonlyArray<NextStepPill>) => NextStepOffers.NextStepOutcome,
    at: DateTime.Utc,
  ) {
    const open = yield* offerLog.openOffer(threadId);
    if (Option.isNone(open)) return;
    if (DateTime.isGreaterThan(DateTime.makeUnsafe(open.value.createdAt), at)) return;
    yield* offerLog.recordOutcome(
      open.value.runId,
      outcome(open.value.pills),
      DateTime.formatIso(at),
    );
  });

  const onEvent = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        return onRunEnded(event.threadId, event.payload);
      case "message.updated": {
        const message = event.payload;
        if (message.role !== "user" || message.streaming) return Effect.void;
        return nextStepsRequestOrigin(message) === "user"
          ? recordOutcome(
              event.threadId,
              (pills) => nextStepOutcomeForMessage(pills, message.text),
              message.createdAt,
            )
          : recordOutcome(event.threadId, () => ({ kind: "ignored" }), message.createdAt);
      }
      case "thread.settled":
        // Auto-settle and agents settle too; only the user's own settle answers the pills.
        return event.payload.settlementSource === "user"
          ? recordOutcome(event.threadId, () => ({ kind: "settled" }), event.occurredAt)
          : Effect.void;
      case "thread.snoozed":
        return recordOutcome(event.threadId, () => ({ kind: "snoozed" }), event.occurredAt);
      default:
        return Effect.void;
    }
  };

  // Saved once, so the pill model never follows later changes to the thread title model.
  const seedModelSelection = serverSettings.getSettings.pipe(
    Effect.flatMap((settings) =>
      settings.nextStepPillsModelSelection === null
        ? serverSettings.updateSettings({
            nextStepPillsModelSelection: defaultNextStepPillsModelSelection(settings),
          })
        : Effect.void,
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("next-step pill model not saved", { cause }),
    ),
  );

  yield* forkParked(
    seedModelSelection.pipe(
      Effect.andThen(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          onEvent(event).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("next-step pills event failed", { type: event.type, cause }),
            ),
          ),
        ),
      ),
    ),
  );

  const subscribe: NextStepPills["Service"]["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const target = yield* eligible(threadId).pipe(Effect.orElseSucceed(() => null));
        if (target !== null) yield* ensure(threadId, target.run.id);
        return SubscriptionRef.changes(offers).pipe(
          Stream.map((current) => current.get(threadId) ?? null),
          Stream.changes,
        );
      }),
    );

  /** Whether `runId` is still the thread's run that pills may follow. */
  const isCurrentRun = (threadId: ThreadId, runId: RunId) =>
    eligible(threadId).pipe(
      Effect.map((target) => target?.run.id === runId),
      Effect.orElseSucceed(() => false),
    );

  const prepare: NextStepPills["Service"]["prepare"] = (threadId, runId) =>
    isCurrentRun(threadId, runId).pipe(
      Effect.flatMap((current) => (current ? ensure(threadId, runId) : Effect.void)),
    );

  const awaitPills: NextStepPills["Service"]["awaitPills"] = Effect.fn("NextStepPills.awaitPills")(
    function* (threadId, runId, timeout) {
      if (!(yield* isCurrentRun(threadId, runId))) return [];
      yield* ensure(threadId, runId);
      const ready = yield* SubscriptionRef.changes(offers).pipe(
        Stream.map((current) => current.get(threadId)),
        Stream.filter((offer) => offer?.runId === runId && offer.status === "ready"),
        Stream.runHead,
        Effect.timeoutOption(timeout),
      );
      return Option.match(Option.flatten(ready), {
        onNone: () => [],
        onSome: (offer) => offer?.pills ?? [],
      });
    },
  );

  const currentPill: NextStepPills["Service"]["currentPill"] = Effect.fn(
    "NextStepPills.currentPill",
  )(
    function* (threadId, runId, index) {
      if (!(yield* isCurrentRun(threadId, runId))) return undefined;
      const stored = yield* offerLog.get(runId);
      return Option.isSome(stored) ? stored.value.pills[index] : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  return NextStepPills.of({ subscribe, prepare, awaitPills, currentPill });
});

export const layer = Layer.effect(NextStepPills, make);
