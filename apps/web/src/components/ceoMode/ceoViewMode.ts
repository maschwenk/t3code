import { useSyncExternalStore } from "react";

const CEO_VIEW_MODES = ["text", "read_aloud", "voice"] as const;
export type CeoViewMode = (typeof CEO_VIEW_MODES)[number];

const TEXT_ONLY: ReadonlySet<CeoViewMode> = new Set<CeoViewMode>(["text"]);
const ALL_MODES: ReadonlySet<CeoViewMode> = new Set<CeoViewMode>(CEO_VIEW_MODES);

/** The modes a machine can run: read aloud and voice need its voice relay. */
export const ceoViewModesReady = (voiceAvailable: boolean): ReadonlySet<CeoViewMode> =>
  voiceAvailable ? ALL_MODES : TEXT_ONLY;

// Kept for the page's life, not saved: a voice session is billed while open and browsers
// hold its audio until a click, so voice never starts by itself when the app opens.
let current: CeoViewMode = "text";
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const setMode = (mode: CeoViewMode) => {
  if (mode === current) return;
  current = mode;
  for (const listener of listeners) listener();
};

/**
 * How CEO mode talks to the user in this window. One the machine cannot run reads as text. Read
 * aloud and voice are one voice session with the mic off or on, so switching between them
 * keeps it open; text closes it.
 */
export function useCeoViewMode(
  voiceAvailable: boolean,
): readonly [CeoViewMode, (mode: CeoViewMode) => void] {
  const stored = useSyncExternalStore(subscribe, () => current);
  return [ceoViewModesReady(voiceAvailable).has(stored) ? stored : "text", setMode] as const;
}
