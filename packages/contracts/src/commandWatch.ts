import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, IsoDateTime, ThreadId } from "./baseSchemas.ts";

/** A command the server reruns on a timer for a thread, waking it when the output changes. */
export const CommandWatchSummary = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  command: Schema.String,
  everyMs: Schema.Number,
  endsAt: IsoDateTime,
  nextCheckAt: IsoDateTime,
  lastCheckAt: Schema.NullOr(IsoDateTime),
  /** The last failed check, or why it was skipped; null once a check succeeds. */
  lastError: Schema.NullOr(Schema.String),
});
export type CommandWatchSummary = typeof CommandWatchSummary.Type;

export const CommandWatchesSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type CommandWatchesSubscribeInput = typeof CommandWatchesSubscribeInput.Type;

export const CommandWatchesSnapshot = Schema.Struct({
  watches: ForwardCompatibleArray(CommandWatchSummary),
});
export type CommandWatchesSnapshot = typeof CommandWatchesSnapshot.Type;

export class CommandWatchesError extends Schema.TaggedError<CommandWatchesError>()(
  "CommandWatchesError",
  { message: Schema.String },
) {}
