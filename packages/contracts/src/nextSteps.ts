import * as Schema from "effect/Schema";

import { RunId, ThreadId } from "./baseSchemas.ts";

/** A next message offered after a run, sent as the user's own message when tapped. */
export const NextStepPill = Schema.Struct({
  /** Button text naming the exact action. */
  label: Schema.String,
  /** The message sent when tapped. */
  message: Schema.String,
  /** One line on what the agent will do. */
  detail: Schema.String,
});
export type NextStepPill = typeof NextStepPill.Type;

export const SubscribeNextStepsInput = Schema.Struct({
  threadId: ThreadId,
});
export type SubscribeNextStepsInput = typeof SubscribeNextStepsInput.Type;

/**
 * The pills for the thread's latest ended run. `pending` while the model works; `ready` with no
 * pills when it failed or ran out of time, so clients show only Settle and Snooze.
 */
export const NextStepOffer = Schema.NullOr(
  Schema.Struct({
    runId: RunId,
    status: Schema.Literals(["pending", "ready"]),
    pills: Schema.Array(NextStepPill),
  }),
);
export type NextStepOffer = typeof NextStepOffer.Type;
