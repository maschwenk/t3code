import * as Atom from "effect/reactivity/Atom";
import { createContext } from "react";

/** Tapping one sends its label to the agent. */
export const THREAD_SHORTCUTS = [
  // oxlint-disable-next-line t3code/no-untranslated-copy -- sent to the agent as is
  { label: "Full send", icon: "bolt" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- sent to the agent as is
  { label: "Full stop", icon: "hand.raised" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- sent to the agent as is
  { label: "Grill me", icon: "flame" },
] as const;

/**
 * Sends a shortcut through a screen's composer. Null while that composer is not mounted or could
 * not send, such as during dictation or an open question.
 */
export function makeThreadShortcutSenderAtom() {
  return Atom.make<{ readonly send: (shortcut: string) => void } | null>(null).pipe(
    Atom.withLabel("mobile:thread-shortcut-sender"),
  );
}

/** One per thread screen: two screens can show the same thread, each with its own composer. */
export const ThreadShortcutSenderContext = createContext(makeThreadShortcutSenderAtom());

/** A half-written message keeps its text; the shortcut goes last, on its own line. */
export function draftWithShortcut(draft: string, shortcut: string): string {
  const text = draft.trimEnd();
  if (text === "") return shortcut;
  // A send that failed leaves the shortcut in the draft for the next tap.
  if (text === shortcut || text.endsWith(`\n${shortcut}`)) return text;
  return `${text}\n\n${shortcut}`;
}
