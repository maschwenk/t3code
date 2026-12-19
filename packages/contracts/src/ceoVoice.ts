import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FactoryAskId } from "./factory.ts";

/**
 * CTO mode's voice. The server holds one realtime voice session per client and relays audio over
 * the WebSocket: `ceo.voice.connect` streams server events to the client, and `ceo.voice.send`
 * carries the client's events up in order. The voice only talks; Claude, run by the server,
 * decides every action through `ceo.act`.
 */

/** Audio both ways is 16-bit little-endian mono PCM at this rate, base64 encoded. */
export const CEO_VOICE_SAMPLE_RATE = 24_000;
/** Bytes in one millisecond of that audio. */
export const CEO_VOICE_BYTES_PER_MS = (CEO_VOICE_SAMPLE_RATE * 2) / 1_000;
/** Most audio one client event may carry: half a second. */
export const CEO_VOICE_MAX_AUDIO_BYTES = 500 * CEO_VOICE_BYTES_PER_MS;
/** Most events one `ceo.voice.send` may carry. */
export const CEO_VOICE_MAX_EVENTS_PER_SEND = 32;
const CEO_VOICE_MAX_TYPED_LENGTH = 2_000;

/** Base64 of whole 16-bit samples; the server rejects an odd byte count. */
export const CeoVoicePcm = Schema.String.check(
  Schema.isMaxLength(Math.ceil(CEO_VOICE_MAX_AUDIO_BYTES / 3) * 4),
);

/** `talk` opens the mic; `read` starts muted, so the voice reads cards and the user taps. */
export const CeoVoiceMode = Schema.Literals(["talk", "read"]);
export type CeoVoiceMode = typeof CeoVoiceMode.Type;

/** Chosen by the client, so it can send before the first server event arrives. */
export const CeoVoiceSessionId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

export const CeoVoiceConnectInput = Schema.Struct({
  voiceSessionId: CeoVoiceSessionId,
  mode: CeoVoiceMode,
  /** Recorded on the actions the voice takes. Absent reads `web`. */
  source: Schema.optional(Schema.Literals(["web", "mobile"])),
});
export type CeoVoiceConnectInput = typeof CeoVoiceConnectInput.Type;

/**
 * `connecting` buffers mic audio; `live` listens and talks; `asleep` hung up after a quiet minute,
 * and talking, a tap (`wake`) or typing reconnects in about a second; `capped` reached today's
 * spending cap, and the stream ends after it, so fall back to text mode.
 */
export const CeoVoiceState = Schema.Literals(["connecting", "live", "asleep", "capped"]);
export type CeoVoiceState = typeof CeoVoiceState.Type;

export const CeoVoiceServerEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("state"),
    state: CeoVoiceState,
    /** The mic is muted (read-aloud): mic audio is ignored until `unmute`. */
    muted: Schema.Boolean,
    /** A request is still being processed, even with the microphone off. */
    working: Schema.optional(Schema.Boolean),
    /** A line for the user, such as why voice stopped. */
    note: Schema.NullOr(Schema.String),
  }),
  /** Assistant speech, in order. Play each chunk as soon as it arrives. */
  Schema.Struct({ type: Schema.Literal("audio"), pcm: Schema.String }),
  /** The user talked over the voice: stop playback and drop every queued chunk now. */
  Schema.Struct({ type: Schema.Literal("audio.drop") }),
  /** A transcript fragment, to append to the turn with the same number. */
  Schema.Struct({
    type: Schema.Literal("transcript"),
    turn: NonNegativeInt,
    speaker: Schema.Literals(["user", "assistant"]),
    /** How the user said it; always `voice` for the assistant. */
    via: Schema.Literals(["voice", "typed"]),
    text: Schema.String,
  }),
  /**
   * The card the voice is on. Actions the user speaks apply to it. A factory card names its ask,
   * with its project's lead thread and its `cardKey` in `threadId` and `briefKey`.
   */
  Schema.Struct({
    type: Schema.Literal("card"),
    threadId: Schema.NullOr(ThreadId),
    briefKey: Schema.NullOr(Schema.String),
    askId: Schema.optionalKey(FactoryAskId),
  }),
  /** An action Claude took for the user; pending ones can be undone with `ceo.undo`. */
  Schema.Struct({
    type: Schema.Literal("action"),
    threadId: ThreadId,
    /** Set when it answered a factory card; `threadId` is then its project's lead thread. */
    askId: Schema.optionalKey(FactoryAskId),
    title: Schema.String,
    outcome: Schema.Literals(["pending", "done", "stale"]),
    summary: Schema.String,
    actionId: Schema.NullOr(TrimmedNonEmptyString),
    commitsAt: Schema.NullOr(IsoDateTime),
  }),
  /** Spending so far. The cap is the daily limit from settings. */
  Schema.Struct({
    type: Schema.Literal("usage"),
    sessionSeconds: Schema.Number,
    todaySeconds: Schema.Number,
    todayUsd: Schema.Number,
    capUsd: Schema.Number,
  }),
]);
export type CeoVoiceServerEvent = typeof CeoVoiceServerEvent.Type;

export const CeoVoiceClientEvent = Schema.Union([
  /**
   * Mic audio, paced in real time, 20 to 500 ms per event. `speech` is the client's own voice
   * detector, when it has one; the server falls back to the audio level.
   */
  Schema.Struct({
    type: Schema.Literal("audio"),
    pcm: CeoVoicePcm,
    speech: Schema.optional(Schema.Boolean),
  }),
  /** Read-aloud: the voice keeps reading, the mic is ignored. */
  Schema.Struct({ type: Schema.Literal("mute") }),
  Schema.Struct({ type: Schema.Literal("unmute") }),
  /** Typed text goes straight to Claude, never into the voice's context. */
  Schema.Struct({
    type: Schema.Literal("typed"),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(CEO_VOICE_MAX_TYPED_LENGTH)),
  }),
  /** A tap or key press: reconnect now if asleep, and count as activity. */
  Schema.Struct({ type: Schema.Literal("wake") }),
  /** Whether the client is still playing assistant audio; keeps the session from hanging up. */
  Schema.Struct({ type: Schema.Literal("playback"), playing: Schema.Boolean }),
]);
export type CeoVoiceClientEvent = typeof CeoVoiceClientEvent.Type;

export const CeoVoiceSendInput = Schema.Struct({
  voiceSessionId: CeoVoiceSessionId,
  /** 0, 1, 2, ... per session; the server applies batches in this order. */
  seq: NonNegativeInt,
  events: Schema.Array(CeoVoiceClientEvent).check(
    Schema.isMaxLength(CEO_VOICE_MAX_EVENTS_PER_SEND),
  ),
});
export type CeoVoiceSendInput = typeof CeoVoiceSendInput.Type;

export class CeoVoiceError extends Schema.TaggedError<CeoVoiceError>()("CeoVoiceError", {
  reason: Schema.Literals([
    /** No realtime voice endpoint or API key is set. */
    "not_configured",
    /** Today's spending already reached the daily cap. */
    "capped",
    /** `ceo.voice.send` named a session this server does not hold. */
    "unknown_session",
    /** The realtime voice endpoint refused or could not be reached. */
    "unavailable",
  ]),
  detail: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const base =
      this.reason === "not_configured"
        ? "CTO mode voice needs a realtime voice endpoint and its API key in Settings."
        : this.reason === "capped"
          ? "CTO mode voice reached today's spending cap. Text mode until tomorrow."
          : this.reason === "unknown_session"
            ? "That voice session ended."
            : "The realtime voice endpoint could not be reached.";
    return this.detail === undefined ? base : `${base} ${this.detail}`;
  }
}
