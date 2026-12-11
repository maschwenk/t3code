import { type CeoCue, renderCeoCue } from "@t3tools/client-runtime/ceo-motivator-sounds";
import { useSyncExternalStore } from "react";

// Per device on purpose: a laptop in a meeting and a phone on a walk want different answers.
const MUTED_KEY = "t3code:ceo-mode:sounds-muted";
const listeners = new Set<() => void>();

function readMuted(): boolean {
  try {
    return window.localStorage.getItem(MUTED_KEY) === "1";
  } catch {
    return false;
  }
}

let muted = readMuted();

function subscribeMuted(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== MUTED_KEY) return;
    muted = readMuted();
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function useCeoSoundsMuted(): boolean {
  return useSyncExternalStore(subscribeMuted, () => muted);
}

/** The same mute outside React, for CEO mode sounds that are not cues, such as the chime. */
export function ceoSoundsMuted(): boolean {
  return muted;
}

export function setCeoSoundsMuted(next: boolean): void {
  muted = next;
  try {
    if (next) window.localStorage.setItem(MUTED_KEY, "1");
    else window.localStorage.removeItem(MUTED_KEY);
  } catch {}
  for (const listener of listeners) listener();
}

let context: AudioContext | null = null;
const buffers = new Map<CeoCue, AudioBuffer>();

/** Browsers start audio only from a user gesture; CEO mode is taps and keys, so the first one unlocks it. */
export function unlockCeoAudio(): void {
  if (typeof AudioContext === "undefined") return;
  context ??= new AudioContext();
  if (context.state === "suspended") void context.resume().catch(() => {});
}

export function playCeoCue(cue: CeoCue): void {
  if (muted || context === null || context.state !== "running") return;
  let buffer = buffers.get(cue);
  if (buffer === undefined) {
    const samples = renderCeoCue(cue, context.sampleRate);
    buffer = context.createBuffer(1, samples.length, context.sampleRate);
    buffer.copyToChannel(samples, 0);
    buffers.set(cue, buffer);
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
}
