import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * Direct push lets an environment send APNs alerts itself, with an APNs key from the
 * operator's own Apple team, to apps signed by that team. T3 Connect's relay can only
 * reach T3's own bundle, so builds signed by another team register here instead.
 */
export const DirectPushRegistrationResult = Schema.Struct({
  // False until `t3 push key` stores an APNs key on this environment.
  apnsConfigured: Schema.Boolean,
});
export type DirectPushRegistrationResult = typeof DirectPushRegistrationResult.Type;

export const DirectPushDeviceUnregisterRequest = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
});
export type DirectPushDeviceUnregisterRequest = typeof DirectPushDeviceUnregisterRequest.Type;

/**
 * Hands the environment the push token of the phone's Live Activity card, so it can update the
 * card itself. Null clears it, when another computer takes over the card.
 */
export const DirectPushLiveActivityRegistrationRequest = Schema.Struct({
  deviceId: TrimmedNonEmptyString,
  activityPushToken: Schema.NullOr(TrimmedNonEmptyString),
});
export type DirectPushLiveActivityRegistrationRequest =
  typeof DirectPushLiveActivityRegistrationRequest.Type;

export const DirectPushLiveActivityRegistrationResult = Schema.Struct({
  // False when this environment has no record of the device; register the device first.
  registered: Schema.Boolean,
});
export type DirectPushLiveActivityRegistrationResult =
  typeof DirectPushLiveActivityRegistrationResult.Type;

/**
 * A button on a direct push alert. The phone shows `title` and, when tapped, sends `id` back with
 * the alert's quick-reply context. `textInput` makes it a reply field instead of a plain button.
 */
export const DirectPushQuickReplyButton = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  textInput: Schema.optional(
    Schema.Struct({ button: TrimmedNonEmptyString, placeholder: Schema.String }),
  ),
});
export type DirectPushQuickReplyButton = typeof DirectPushQuickReplyButton.Type;

/**
 * What a direct push alert carries so its buttons can answer the thread without opening the app.
 * Message texts stay on the computer; the phone only ever sends back which button was tapped.
 */
export const DirectPushQuickReplies = Schema.Struct({
  /** One per alert, so a retried tap is not sent twice. */
  key: TrimmedNonEmptyString,
  /** The finished run the buttons answer. */
  runId: Schema.optional(RunId),
  /** The pending question the buttons answer. */
  requestId: Schema.optional(RuntimeRequestId),
  questionId: Schema.optional(TrimmedNonEmptyString),
  buttons: Schema.Array(DirectPushQuickReplyButton),
});
export type DirectPushQuickReplies = typeof DirectPushQuickReplies.Type;

export const DirectPushQuickReplyAction = Schema.Union([
  /** Sends the run's next-step pill at `index` as the user's message. */
  Schema.Struct({ kind: Schema.Literal("pill"), runId: RunId, index: NonNegativeInt }),
  Schema.Struct({ kind: Schema.Literal("settle"), runId: RunId }),
  /** Snoozes until the user's "tomorrow" snooze preset, else 9 AM tomorrow on the computer. */
  Schema.Struct({ kind: Schema.Literal("snooze"), runId: RunId }),
  /** Sends typed text as the user's message. */
  Schema.Struct({ kind: Schema.Literal("reply"), runId: RunId, text: TrimmedNonEmptyString }),
  /** Answers a pending question with the option at `index`. */
  Schema.Struct({
    kind: Schema.Literal("choice"),
    requestId: RuntimeRequestId,
    questionId: TrimmedNonEmptyString,
    index: NonNegativeInt,
  }),
  /** Answers a pending question with typed text. */
  Schema.Struct({
    kind: Schema.Literal("answer"),
    requestId: RuntimeRequestId,
    questionId: TrimmedNonEmptyString,
    text: TrimmedNonEmptyString,
  }),
]);
export type DirectPushQuickReplyAction = typeof DirectPushQuickReplyAction.Type;

export const DirectPushQuickReplyRequest = Schema.Struct({
  threadId: ThreadId,
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  action: DirectPushQuickReplyAction,
});
export type DirectPushQuickReplyRequest = typeof DirectPushQuickReplyRequest.Type;

export const DirectPushQuickReplyResult = Schema.Struct({
  /**
   * `stale` when the thread moved on since the alert (a newer run, an answered question, a pill
   * that no longer exists), so nothing was done.
   */
  outcome: Schema.Literals(["sent", "stale"]),
});
export type DirectPushQuickReplyResult = typeof DirectPushQuickReplyResult.Type;
