import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CompletionNotificationTriage from "./CompletionNotificationTriage.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** How a run that may change its thread's state ended, or that it stopped to ask the user. */
type RunOutcome = "completed" | "failed" | "asked";

/**
 * The run outcome an event reports, if it is one this worker acts on. `key` names it once: a run
 * can ask more than once, and each request is checked.
 */
export function runOutcomeOf(event: OrchestrationV2DomainEvent): {
  readonly runId: RunId;
  readonly outcome: RunOutcome;
  readonly key: string;
} | null {
  if (event.type === "run.updated") {
    const { status, id } = event.payload;
    return status === "completed" || status === "failed"
      ? { runId: id, outcome: status, key: `${id}:${status}` }
      : null;
  }
  // Questions and approvals are runtime requests; cards that wait on the user are turn items.
  const asks =
    (event.type === "runtime-request.updated" && event.payload.status === "pending") ||
    (event.type === "turn-item.updated" && event.payload.status === "waiting");
  if (!asks || event.runId === undefined) return null;
  return { runId: event.runId, outcome: "asked", key: `${event.runId}:asked:${event.payload.id}` };
}

/**
 * Records a run with nothing new so a monitor's check-ins neither show Done nor move the thread,
 * and brings back a settled thread once its scheduled check has news, fails, or asks the user.
 * It reuses the alert's verdict, so it asks the model nothing new.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const triage = yield* CompletionNotificationTriage.CompletionNotificationTriage;

  const afterRun = Effect.fn("QuietRunRecorder.afterRun")(
    function* (threadId: ThreadId, runId: RunId, outcome: RunOutcome) {
      const settings = yield* serverSettings.getSettings;
      const thread = yield* projections.getThread(threadId);
      if (thread.deletedAt !== null) return;
      const settled = thread.settledOverride === "settled";
      if (outcome === "asked") {
        // Not every waiting item waits on the user; the shell's pending request is the one that
        // does, and a card left from before the thread settled is not this check asking.
        const request = settled
          ? (yield* projections.getThreadShell(threadId))?.pendingRuntimeRequest
          : null;
        if (
          request == null ||
          thread.settledAt === null ||
          DateTime.toEpochMillis(request.createdAt) <= DateTime.toEpochMillis(thread.settledAt)
        ) {
          return;
        }
      }
      // Delegated threads alert through their parent, so they are not worth a model call. Their
      // own agent can still mark a run quiet.
      const judged =
        outcome === "completed" && settings.notificationTriage && !isDelegatedAppThread(thread);
      const quiet =
        outcome === "completed" &&
        (thread.quietRun?.runId === runId ||
          (judged && (yield* triage.judge({ threadId, runId })).quiet));
      if (quiet && judged) {
        yield* orchestrator.dispatch({
          type: "thread.quiet-run.record",
          // One per run, so a repeat verdict replays the receipt instead of recording again.
          commandId: CommandId.make(`server:quiet-run:${runId}`),
          threadId,
          runId,
        });
      }
      if (quiet || !settled) return;
      if (outcome === "completed") {
        const shell = yield* projections.getThreadShell(threadId);
        // A check that ended without a reply has no news to bring its thread back for.
        if (shell?.latestRunId === runId && shell.latestRunQuiet === true) return;
      }
      yield* orchestrator.dispatch({
        type: "thread.scheduled-run.reopen",
        // One per run: once the thread is back, the run has nothing more to say about it.
        commandId: CommandId.make(`server:scheduled-run-reopen:${runId}`),
        threadId,
        runId,
      });
    },
    (effect, threadId, runId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("updating a thread after its run failed", {
                threadId,
                runId,
                cause,
              }),
        ),
      ),
  );

  /**
   * Finishes checks whose verdict a restart cut short: a settled thread whose latest run, sent
   * after it settled, ended without being recorded quiet.
   */
  const reconcile = Effect.fn("QuietRunRecorder.reconcile")(function* () {
    const { threads } = yield* orchestrator.getShellSnapshot({ location: "active" });
    yield* Effect.forEach(
      threads,
      (thread) => {
        const runId = thread.latestRunId;
        if (
          thread.settledOverride !== "settled" ||
          runId == null ||
          thread.quietRun?.runId === runId ||
          thread.settledAt == null ||
          thread.latestRunRequestedAt == null ||
          DateTime.toEpochMillis(thread.latestRunRequestedAt) <=
            DateTime.toEpochMillis(thread.settledAt)
        ) {
          return Effect.void;
        }
        if (thread.pendingRuntimeRequest != null) return afterRun(thread.id, runId, "asked");
        return thread.status === "completed" || thread.status === "failed"
          ? afterRun(thread.id, runId, thread.status)
          : Effect.void;
      },
      { concurrency: 4, discard: true },
    );
  });

  const start = Effect.fn("QuietRunRecorder.start")(function* () {
    // Keyed by outcome: a news run still waiting on its verdict must reopen its thread even after
    // a newer run finishes.
    const pending = yield* FiberMap.make<string>();
    // Runs report the same outcome more than once; each is handled once.
    const handled = new Map<ThreadId, string>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        const ended = runOutcomeOf(event);
        if (ended === null || handled.get(event.threadId) === ended.key) return Effect.void;
        handled.set(event.threadId, ended.key);
        return FiberMap.run(
          pending,
          ended.key,
          afterRun(event.threadId, ended.runId, ended.outcome),
          { onlyIfMissing: true },
        );
      }),
    );
    yield* forkParked(
      reconcile().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("finishing checks cut short by a restart failed", { cause }),
        ),
      ),
    );
  });
  return { start, afterRun, reconcile };
});
