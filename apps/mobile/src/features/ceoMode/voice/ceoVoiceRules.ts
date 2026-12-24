import type { CeoCardAction } from "@t3tools/contracts/ceoMode";

export type CeoHeadsetCommand = "togglePlayPause" | "play" | "pause";

/**
 * How long voice stays connected while a call or another app holds the audio: long enough for
 * Siri or a declined call. Past it the stream closes, so the server stops billing and doesn't
 * wake to read new cards to a phone that drops the sound; a new stream opens when the audio is
 * back.
 */
export const CEO_VOICE_PAUSED_HANG_UP_MS = 10_000;

/**
 * What a headset press (AirPods, a wired remote) or a lock-screen button does. Asleep, a press or
 * Play wakes the voice. Awake, a press or Pause mutes the microphone. Nothing here unmutes it:
 * talking starts on the screen, where the microphone prompt and the session switch can run.
 * Paused, a call or another app has the audio, and the press is not for the voice.
 */
export function ceoHeadsetAction(
  command: CeoHeadsetCommand,
  state: { readonly asleep: boolean; readonly muted: boolean; readonly paused: boolean },
): "wake" | "mute" | "none" {
  if (state.paused) return "none";
  if (state.asleep) return command === "pause" ? "none" : "wake";
  if (command === "play" || state.muted) return "none";
  return "mute";
}

/**
 * Whether the card view offers voice on a machine: a connected machine that offers it. Once voice
 * ran on this visit it stays through a dropped connection and while a reconnected machine's
 * settings load, since the voice loop reconnects on its own and a locked phone can't start audio
 * again; only the machine saying it has no voice turns it off then.
 */
export function ceoVoiceOffered(
  machine: { readonly connected: boolean; readonly voice: boolean | null },
  usedThisVisit: boolean,
): boolean {
  if (usedThisVisit) return machine.voice !== false;
  return machine.connected && machine.voice === true;
}

/** A tap that acts on a card wakes a sleeping voice; opening the thread leaves the view instead. */
export function ceoActionWakesVoice(action: CeoCardAction): boolean {
  return action.kind !== "open";
}
