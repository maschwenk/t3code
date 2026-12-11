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

/** Decoded length of base64 text, without decoding it. */
export function base64ByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export const pcmDurationMs = (byteLength: number) => byteLength / CEO_VOICE_BYTES_PER_MS;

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
