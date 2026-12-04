import {
  CommandId,
  isDelegatedAppThread,
  isThreadMuted,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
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

/** The run outcome an event reports, if it is one this worker acts on. */
export function runOutcomeOf(
  event: OrchestrationV2DomainEvent,
): { readonly runId: RunId; readonly outcome: RunOutcome } | null {
  if (event.type === "run.updated") {
    const { status, id } = event.payload;
    return status === "completed" || status === "failed" ? { runId: id, outcome: status } : null;
  }
  if (event.type === "runtime-request.updated" && event.payload.status === "pending") {
    return event.runId === undefined ? null : { runId: event.runId, outcome: "asked" };
  }
  return null;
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
      // Delegated threads alert through their parent, and a muted thread shows no Done to keep
      // quiet, so neither is worth a model call. Their own agent can still mark a run quiet.
      const judged =
        outcome === "completed" &&
        settings.notificationTriage &&
        !isDelegatedAppThread(thread) &&
        !isThreadMuted(thread.tags);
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

  const start = Effect.fn("QuietRunRecorder.start")(function* () {
    // Keyed by run and outcome: a news run still waiting on its verdict must reopen its thread
    // even after a newer run finishes.
    const pending = yield* FiberMap.make<string>();
    // Runs report the same outcome more than once; each is handled once.
    const handled = new Map<ThreadId, string>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        const ended = runOutcomeOf(event);
        if (ended === null) return Effect.void;
        const key = `${ended.runId}:${ended.outcome}`;
        if (handled.get(event.threadId) === key) return Effect.void;
        handled.set(event.threadId, key);
        return FiberMap.run(pending, key, afterRun(event.threadId, ended.runId, ended.outcome), {
          onlyIfMissing: true,
        });
      }),
    );
  });
  return { start, afterRun };
});
