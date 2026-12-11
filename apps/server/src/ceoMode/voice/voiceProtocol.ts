import { CEO_VOICE_BYTES_PER_MS, CEO_VOICE_MAX_AUDIO_BYTES } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The voice model sessions are opened with. */
export const CEO_VOICE_MODEL = "gpt-live-1.1";

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * A client's base64 PCM as bytes, or null when it is not base64, holds a half sample, or is longer
 * than one event may carry. Node's decoder skips characters it does not know, so check first.
 */
export function decodeClientPcm(base64: string): Uint8Array | null {
  if (base64.length === 0 || !BASE64.test(base64)) return null;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length % 2 !== 0 || bytes.length > CEO_VOICE_MAX_AUDIO_BYTES) return null;
  return bytes;
}

export const pcmDurationMs = (byteLength: number) => byteLength / CEO_VOICE_BYTES_PER_MS;

/** `ms` of silence as base64 PCM16, the format the endpoint takes. */
export const silencePcm = (ms: number): string =>
  Buffer.alloc(Math.max(0, Math.floor(ms)) * CEO_VOICE_BYTES_PER_MS).toString("base64");

/** Root mean square of 16-bit little-endian samples: about 30 in a quiet room, thousands in speech. */
export function pcmLevel(bytes: Uint8Array): number {
  const samples = bytes.length >> 1;
  if (samples === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2);
  let sum = 0;
  for (let index = 0; index < samples; index++) {
    const value = view.getInt16(index * 2, true);
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

/** Speech starts after this much loud audio and ends after this much quiet. */
const SPEECH_LEVEL = 500;
const SPEECH_START_MS = 60;
const SPEECH_END_MS = 700;

export interface SpeechState {
  readonly speaking: boolean;
  readonly loudMs: number;
  readonly quietMs: number;
}

export const QUIET: SpeechState = { speaking: false, loudMs: 0, quietMs: 0 };

/**
 * Follows whether the user is talking, from each mic chunk. The client's own voice detector wins
 * when it sends one; otherwise the audio level decides, with a short delay each way so a click
 * does not start speech and a pause between words does not end it.
 */
export function nextSpeechState(
  state: SpeechState,
  chunk: { readonly durationMs: number; readonly level: number; readonly hint?: boolean },
): { readonly state: SpeechState; readonly started: boolean; readonly ended: boolean } {
  if (chunk.hint !== undefined) {
    const next = chunk.hint
      ? { speaking: true, loudMs: state.loudMs + chunk.durationMs, quietMs: 0 }
      : { speaking: false, loudMs: 0, quietMs: state.quietMs + chunk.durationMs };
    return {
      state: next,
      started: next.speaking && !state.speaking,
      ended: !next.speaking && state.speaking,
    };
  }
  const loud = chunk.level >= SPEECH_LEVEL;
  const loudMs = loud ? state.loudMs + chunk.durationMs : 0;
  const quietMs = loud ? 0 : state.quietMs + chunk.durationMs;
  const speaking = state.speaking ? quietMs < SPEECH_END_MS : loudMs >= SPEECH_START_MS;
  return {
    state: { speaking, loudMs, quietMs },
    started: speaking && !state.speaking,
    ended: !speaking && state.speaking,
  };
}

/** Assistant audio below this level is silence: the endpoint streams it between answers too. */
export const OUTPUT_SILENCE_LEVEL = 100;
/** Silence relayed after speech, so pauses inside an answer survive and the rest is not sent. */
const MAX_PAUSE_MS = 1_000;
/** The longest a barge-in drops the interrupted answer, however long the user talks. */
const DROP_MAX_MS = 3_000;
/** How long a client's "still playing" counts without another report. */
const CLIENT_PLAYING_MS = 15_000;
/** The longest the voice is held back while Claude works; Claude itself times out at 20 s. */
const HOLD_MAX_MS = 25_000;
/** Quiet that ends a cut: pauses inside one answer were 200 to 600 ms in testing. */
const CUT_QUIET_MS = 700;

export interface OutputState {
  /** When the client's queue of relayed assistant audio runs out, by the server's count. */
  readonly playbackEnd: number;
  /** When the last relayed speech finishes playing, by the server's count. */
  readonly speechEnd: number;
  /** Set by a barge-in: the interrupted answer is dropped until the user stops and it falls silent. */
  readonly droppingSince: number | null;
  /**
   * Until when the client says it is still playing. Kept apart from `speechEnd`: a client also
   * plays the pauses relayed after speech, and counting those would relay more pauses.
   */
  readonly clientPlayingUntil: number;
  /** Set from a hand-off until Claude's result: the voice's own words meanwhile are dropped. */
  readonly heldSince: number | null;
  /**
   * Set when the voice's answer is cut: all of it is dropped, pauses too, until the voice has been
   * quiet `CUT_QUIET_MS` with the user not talking. `quietMs` counts the silence sent since its last sound.
   */
  readonly cut: { readonly quietMs: number; readonly lastAt: number } | null;
}

export const OUTPUT_IDLE: OutputState = {
  playbackEnd: 0,
  speechEnd: 0,
  droppingSince: null,
  clientPlayingUntil: 0,
  heldSince: null,
  cut: null,
};

/** Until when the voice is talking, by the server's count or the client's own report. */
export const outputTalkingUntil = (state: OutputState) =>
  Math.max(state.speechEnd, state.clientPlayingUntil);

/**
 * Whether to relay one chunk of assistant audio, assuming the client plays each chunk at the
 * later of its arrival and the end of the one before. Silence is relayed only as a pause right
 * after speech. After a barge-in, speech is dropped while the user is still talking and until the
 * endpoint goes silent: a pause in the interrupted answer is not its end.
 */
export function nextOutputState(
  state: OutputState,
  chunk: { readonly durationMs: number; readonly level: number },
  nowMs: number,
  userSpeaking = false,
): { readonly state: OutputState; readonly relay: boolean } {
  if (state.cut !== null) {
    const { quietMs, lastAt } = state.cut;
    // No audio at all for as long counts as quiet too.
    if ((quietMs >= CUT_QUIET_MS || nowMs - lastAt >= CUT_QUIET_MS) && !userSpeaking) {
      return nextOutputState({ ...state, cut: null }, chunk, nowMs, userSpeaking);
    }
    const quiet = chunk.level >= OUTPUT_SILENCE_LEVEL ? 0 : quietMs + chunk.durationMs;
    return { state: { ...state, cut: { quietMs: quiet, lastAt: nowMs } }, relay: false };
  }
  if (state.heldSince !== null) {
    if (nowMs - state.heldSince < HOLD_MAX_MS) return { state, relay: false };
    return nextOutputState(outputRelease(state, nowMs), chunk, nowMs, userSpeaking);
  }
  const speech = chunk.level >= OUTPUT_SILENCE_LEVEL;
  if (
    state.droppingSince !== null &&
    (speech || userSpeaking) &&
    nowMs - state.droppingSince < DROP_MAX_MS
  ) {
    return { state, relay: false };
  }
  const start = Math.max(state.playbackEnd, nowMs);
  if (!speech && start >= state.speechEnd + MAX_PAUSE_MS) {
    return { state: { ...state, droppingSince: null }, relay: false };
  }
  const playbackEnd = start + chunk.durationMs;
  return {
    state: {
      ...state,
      playbackEnd,
      speechEnd: speech ? playbackEnd : state.speechEnd,
      droppingSince: null,
    },
    relay: true,
  };
}

/** The user talked over the voice: the client drops its queue, and the rest of the answer is dropped here. */
export const outputBargeIn = (state: OutputState, nowMs: number): OutputState => ({
  playbackEnd: nowMs,
  speechEnd: nowMs,
  droppingSince: nowMs,
  clientPlayingUntil: nowMs,
  heldSince: state.heldSince,
  cut: state.cut,
});

/**
 * The voice's answer must not be heard, however it goes on: all it says is dropped until it falls
 * quiet. For speech over a result being checked, which never counted as talking, when the user
 * talks over it or its transcript turns out to have no timeline: a pause in it is not its end.
 */
export const outputCut = (state: OutputState, nowMs: number): OutputState => ({
  ...state,
  cut: { quietMs: 0, lastAt: nowMs },
});

/** A request went to Claude: the voice's own words are held back until its result. */
export const outputHold = (state: OutputState, nowMs: number): OutputState =>
  state.heldSince === null ? { ...state, heldSince: nowMs, cut: null } : state;

/** Claude's result went to the voice: the rest of any guess it is saying is dropped until it pauses. */
export const outputRelease = (state: OutputState, nowMs: number): OutputState =>
  state.heldSince === null ? state : { ...state, heldSince: null, droppingSince: nowMs };

/** Claude's result went to the voice and its words decide what is relayed: nothing is held. */
export const outputOpen = (state: OutputState): OutputState => ({
  ...state,
  heldSince: null,
  droppingSince: null,
  cut: null,
});

/**
 * Whether the voice finished a result sent at `since`: its words were heard, its audio went out,
 * and it has been quiet for `pauseMs` since. The words can arrive before their audio.
 */
export const answerFinished = (
  state: OutputState,
  answer: { readonly since: number; readonly said: boolean },
  nowMs: number,
  pauseMs: number,
) => answer.said && state.speechEnd > answer.since && nowMs >= outputTalkingUntil(state) + pauseMs;

/** Whether the voice's words are being dropped, so their transcript is not shown either. */
export const outputDropping = (state: OutputState) =>
  state.heldSince !== null || state.droppingSince !== null || state.cut !== null;

/** A client's report of its own playback, which lags the server's count on a slow device. */
export function outputPlayback(state: OutputState, playing: boolean, nowMs: number): OutputState {
  return playing
    ? { ...state, clientPlayingUntil: nowMs + CLIENT_PLAYING_MS }
    : {
        ...state,
        playbackEnd: Math.min(state.playbackEnd, nowMs),
        speechEnd: Math.min(state.speechEnd, nowMs),
        clientPlayingUntil: nowMs,
      };
}

/** Decoded assistant audio, for its level and length. */
export const decodeOutputPcm = (base64: string): Uint8Array => Buffer.from(base64, "base64");

/**
 * The WebSocket URL for live sessions on the configured endpoint. Takes a base URL with or
 * without `/v1`, or the full sessions URL; `http(s)` becomes `ws(s)`. Null when it is not a URL.
 */
export function liveSessionsUrl(endpointUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(endpointUrl.trim());
  } catch {
    return null;
  }
  const scheme =
    url.protocol === "https:" || url.protocol === "wss:"
      ? "wss:"
      : url.protocol === "http:" || url.protocol === "ws:"
        ? "ws:"
        : null;
  if (scheme === null || url.username !== "" || url.password !== "") return null;
  const path = url.pathname.replace(/\/+$/, "");
  const sessionsPath = path.endsWith("/live/sessions")
    ? path
    : path.endsWith("/v1")
      ? `${path}/live/sessions`
      : `${path}/v1/live/sessions`;
  return `${scheme}//${url.host}${sessionsPath}`;
}

/** The server events of a live session that CEO mode reads; any other event is ignored. */
export const LiveServerEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("session.started"),
    session: Schema.Struct({ id: Schema.String }),
  }),
  Schema.Struct({ type: Schema.Literal("session.output_audio.delta"), delta: Schema.String }),
  Schema.Struct({
    type: Schema.Literals(["session.input_transcript.delta", "session.output_transcript.delta"]),
    delta: Schema.String,
    /** Where the fragment starts and ends on the session's timeline, in ms. */
    start_ms: Schema.optional(Schema.Number),
    end_ms: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("session.delegation.created"),
    delegation: Schema.Struct({ id: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.usage.updated"),
    usage: Schema.Struct({ seconds: Schema.Number }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.closed"),
    reason: Schema.String,
    usage: Schema.optional(Schema.Struct({ seconds: Schema.Number })),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    error: Schema.Struct({
      message: Schema.String,
      code: Schema.optional(Schema.String),
      client_event_id: Schema.optional(Schema.String),
    }),
  }),
]);
export type LiveServerEvent = typeof LiveServerEvent.Type;

const decodeLiveEvent = Schema.decodeUnknownOption(Schema.fromJsonString(LiveServerEvent));

/** One frame from the endpoint, or null for frames CEO mode does not use. */
export const parseLiveEvent = (frame: string): LiveServerEvent | null =>
  Option.getOrNull(decodeLiveEvent(frame));
