import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NextStepPills from "../orchestration-v2/NextStepPills.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  completionQuickReplies,
  DirectPushQuickReplyReadError,
  DirectPushQuickReplySource,
  questionQuickReplies,
  quickReplyCommand,
  snoozeUntilTomorrow,
} from "./quickReplies.ts";
import { awaitRequestCard } from "./requestCard.ts";

/**
 * How long a completion alert waits for its pills. Pills start when the run ends (or, for a run
 * the user did not start, when its alert is certain), and the alert already holds about five
 * seconds before this wait begins. The alert sends as soon as pills are ready, so only a slow
 * generation delays it, by at most this long.
 */
const PILL_WAIT = "10 seconds";

export const layer = Layer.effect(
  DirectPushQuickReplySource,
  Effect.gen(function* () {
    const pills = yield* NextStepPills.NextStepPills;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const random = yield* SecureRandom.SecureRandom;

    const forAlert: DirectPushQuickReplySource["Service"]["forAlert"] = Effect.fn(
      "DirectPushQuickReplySource.forAlert",
    )(
      function* (subject) {
        const { state } = subject;
        const key = yield* random.uuidV4();
        if (state.phase === "completed" && subject.runId !== undefined) {
          const offered = yield* pills.awaitPills(state.threadId, subject.runId, PILL_WAIT);
          return completionQuickReplies({ key, runId: subject.runId, pills: offered });
        }
        if (state.phase === "waiting_for_input" && subject.requestId !== undefined) {
          const { request, item } = yield* awaitRequestCard(
            projections.getRuntimeResponseContext(state.threadId, subject.requestId),
          );
          // A question answered by sending a message, not a live response, opens the app.
          if (
            request?.status !== "pending" ||
            request.responseCapability.type !== "live" ||
            item?.type !== "user_input_request" ||
            item.responseMode === "message"
          ) {
            return undefined;
          }
          return questionQuickReplies({
            key,
            requestId: subject.requestId,
            questions: item.questions,
          });
        }
        return undefined;
      },
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("direct push alert goes without quick replies", { cause }).pipe(
              Effect.as(undefined),
            ),
      ),
    );

    const commandFor: DirectPushQuickReplySource["Service"]["commandFor"] = Effect.fn(
      "DirectPushQuickReplySource.commandFor",
    )(
      function* (request) {
        const { threadId, action } = request;
        if (action.kind === "choice" || action.kind === "answer") {
          const { request: pending, item } = yield* projections.getRuntimeResponseContext(
            threadId,
            action.requestId,
          );
          return quickReplyCommand(request, {
            question:
              item?.type === "user_input_request"
                ? { pending: pending?.status === "pending", questions: item.questions }
                : undefined,
          });
        }
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
          latestRunLimit: 3,
        });
        switch (action.kind) {
          case "pill":
            return quickReplyCommand(request, {
              runs,
              pill: yield* pills.currentPill(threadId, action.runId, action.index),
            });
          case "snooze": {
            const settings = yield* serverSettings.getSettings;
            const now = yield* DateTime.nowInCurrentZone.pipe(DateTime.withCurrentZoneLocal);
            return quickReplyCommand(request, {
              runs,
              snoozedUntil: snoozeUntilTomorrow(settings.snoozePresets, now),
            });
          }
          default:
            return quickReplyCommand(request, { runs });
        }
      },
      Effect.mapError((cause) => new DirectPushQuickReplyReadError({ cause })),
    );

    return DirectPushQuickReplySource.of({ prepare: pills.prepare, forAlert, commandFor });
  }),
);
