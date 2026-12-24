import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
  UnknownContextRecord,
} from "@t3tools/contracts/composerContext";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "./composerContextReferences.ts";

/**
 * Sent as a payload record rather than a kind of its own in `COMPOSER_CONTEXT_KINDS`: servers
 * that predate it still hand the payload to the agent, where an unknown bare kind is dropped.
 */
const LOCATION_CONTEXT_KIND = "location";

const AGENT_NOTE =
  "Where the user was when they sent this message. Use it when the request depends on place, and ignore it otherwise. It is private: never put it in commits, pull requests, issues, chat posts or anything else other people can read.";

const LocationContextPayload = Schema.Struct({
  latitude: Schema.Number,
  longitude: Schema.Number,
  accuracyMeters: Schema.NullOr(Schema.Number),
  nearestAddress: Schema.NullOr(Schema.String),
  measuredAt: Schema.String,
  /** Only on a reading attached as the message was sent; a draft can wait for days. */
  ageWhenSentSeconds: Schema.optionalKey(Schema.Number),
  note: Schema.String,
});
export type LocationContextPayload = typeof LocationContextPayload.Type;

const decodePayload = Schema.decodeUnknownOption(LocationContextPayload);

export interface MeasuredLocation {
  readonly latitude: number;
  readonly longitude: number;
  /** Phones report zero or less when they don't know. */
  readonly accuracyMeters: number | null;
  readonly nearestAddress: string | null;
  /** Epoch milliseconds. */
  readonly measuredAt: number;
}

export function locationContextRecord(input: {
  readonly location: MeasuredLocation;
  readonly label: string;
  readonly id: string;
  /** Epoch milliseconds, when the record is made as its message is sent. */
  readonly sentAt?: number;
}): UnknownContextRecord {
  const { location } = input;
  return {
    version: 1,
    kind: LOCATION_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(LOCATION_CONTEXT_KIND, input.id),
    label: sanitizeComposerContextLabel(input.label, LOCATION_CONTEXT_KIND),
    payload: {
      // Six decimals is about 10 cm; more is noise the agent would repeat.
      latitude: Number(location.latitude.toFixed(6)),
      longitude: Number(location.longitude.toFixed(6)),
      accuracyMeters:
        location.accuracyMeters !== null && location.accuracyMeters > 0
          ? Math.max(1, Math.round(location.accuracyMeters))
          : null,
      nearestAddress: location.nearestAddress,
      measuredAt: DateTime.formatIso(DateTime.makeUnsafe(location.measuredAt)),
      ...(input.sentAt === undefined
        ? {}
        : {
            ageWhenSentSeconds: Math.max(
              0,
              Math.round((input.sentAt - location.measuredAt) / 1_000),
            ),
          }),
      note: AGENT_NOTE,
    } satisfies LocationContextPayload,
  };
}

export function readLocationContext(
  record: ComposerContextRecord | undefined,
): LocationContextPayload | null {
  if (record?.kind !== LOCATION_CONTEXT_KIND || !("payload" in record)) return null;
  return Option.getOrNull(decodePayload(record.payload));
}

/** Drops a location that ends the message on its own line, so titles name what was asked. */
export function withoutTrailingLocationContext(text: string): string {
  const last = collectComposerContextReferences(text).at(-1);
  if (last?.kind !== LOCATION_CONTEXT_KIND || text.slice(last.end).trim() !== "") return text;
  const before = text.slice(0, last.start);
  return before === "" || before.endsWith("\n\n") ? before.trimEnd() : text;
}

/** The message as people other than its author may see it, with no trace of where they were. */
export function withoutLocationContext<
  Message extends {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
  },
>(message: Message): Message {
  const text = replaceComposerContextReferences(
    withoutTrailingLocationContext(message.text),
    (reference) => (reference.kind === LOCATION_CONTEXT_KIND ? "[location]" : reference.source),
  );
  if (message.context === undefined) return { ...message, text };
  const records = message.context.records.filter((record) => record.kind !== LOCATION_CONTEXT_KIND);
  return { ...message, text, context: { ...message.context, records } };
}

export function hasLocationContext(text: string): boolean {
  return collectComposerContextReferences(text).some(
    (reference) => reference.kind === LOCATION_CONTEXT_KIND,
  );
}
