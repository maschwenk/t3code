import type { CeoVoiceAction } from "@t3tools/client-runtime/ceo-voice";
import type { CeoCard, CeoLine, ThreadId } from "@t3tools/contracts";

import { type CeoSessionTally, ceoVoiceTallyKey, EMPTY_CEO_SESSION_TALLY } from "./ceoCard.logic";

/** The line can drop a card before the voice's action on it arrives, so recent cards are kept. */
const CARDS_KEPT = 64;

export interface CeoSessionTallyStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => CeoSessionTally;
  /** An answer in its undo window; each action id counts once. */
  readonly count: (actionId: string, key: keyof CeoSessionTally) => void;
  /** An undo went through, so the action no longer counts. */
  readonly undone: (actionId: string) => void;
  /** Each line as it arrives, so the voice's actions are read against the card they acted on. */
  readonly seeLine: (line: CeoLine | null) => void;
  readonly countVoice: (action: CeoVoiceAction) => void;
}

/** Cards answered while CEO mode is open, on the page or by voice, for the empty line. */
export function createCeoSessionTally(): CeoSessionTallyStore {
  let counts = EMPTY_CEO_SESSION_TALLY;
  const byAction = new Map<string, keyof CeoSessionTally>();
  const cards = new Map<ThreadId, CeoCard>();
  const voice = new Map<
    string,
    { threadId: ThreadId; askId: string | null; key: keyof CeoSessionTally }
  >();
  let latest: CeoLine | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: CeoSessionTally) => {
    counts = next;
    for (const listener of listeners) listener();
  };
  const count = (actionId: string, key: keyof CeoSessionTally) => {
    if (byAction.has(actionId)) return;
    byAction.set(actionId, key);
    publish({ ...counts, [key]: counts[key] + 1 });
  };
  // The voice stream and card line travel independently. Either can arrive first.
  const matchVoice = () => {
    if (!latest || !voice.size) return;
    for (const note of latest.notes) {
      if (!note.actionId) continue;
      const entry = voice.get(note.actionId);
      if (!entry || entry.threadId !== note.threadId || entry.askId !== (note.askId ?? null)) {
        continue;
      }
      voice.delete(note.actionId);
      if (note.kind === "sent") count(note.actionId, entry.key);
    }
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => counts,
    count,
    undone: (actionId) => {
      const key = byAction.get(actionId);
      if (key === undefined) return;
      byAction.delete(actionId);
      publish({ ...counts, [key]: Math.max(0, counts[key] - 1) });
    },
    seeLine: (line) => {
      latest = line;
      matchVoice();
      for (const card of line?.cards ?? []) {
        cards.delete(card.threadId);
        cards.set(card.threadId, card);
      }
      for (const threadId of cards.keys()) {
        if (cards.size <= CARDS_KEPT) break;
        cards.delete(threadId);
      }
    },
    countVoice: (action) => {
      if (action.actionId === null) return;
      // A factory card's thread id is its lead's, whose own card says nothing about the answer.
      const askId = action.askId ?? null;
      const key = ceoVoiceTallyKey(
        action,
        askId === null ? (cards.get(action.threadId) ?? null) : null,
      );
      if (key === null) return;
      voice.set(action.actionId, { threadId: action.threadId, askId, key });
      if (voice.size > CARDS_KEPT) voice.delete(voice.keys().next().value!);
      matchVoice();
    },
  };
}
