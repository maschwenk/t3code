import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import { useSyncExternalStore } from "react";

/** Words heard so far while recording: `settled` won't change again, `tentative` still may. */
export type LiveWords = { readonly settled: string; readonly tentative: string };

let current: LiveWords | null = null;
const listeners = new Set<() => void>();

/**
 * The one dictation's live words (the app has one microphone), shown while it records and never
 * inserted: the text that goes in is the whole recording's transcription.
 */
export const liveWordsStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: (): LiveWords | null => current,
  onPhase(phase: VoiceInputPhase) {
    if (phase === "idle" || phase === "error" || phase === "preparing") liveWordsStore.set(null);
  },
  set(next: LiveWords | null) {
    if (next === current) return;
    if (next && current && next.settled === current.settled && next.tentative === current.tentative)
      return;
    current = next && (next.settled || next.tentative) ? next : null;
    for (const listener of listeners) listener();
  },
};

export function useLiveWords(): LiveWords | null {
  return useSyncExternalStore(liveWordsStore.subscribe, liveWordsStore.getSnapshot);
}
