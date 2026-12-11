import type { CeoVoiceBubble } from "@t3tools/client-runtime/ceo-voice";

/** Per assistant bubble turn, the `[start, end)` character ranges that never played. */
export type CeoVoiceUnheard = ReadonlyMap<number, ReadonlyArray<readonly [number, number]>>;

export const NOTHING_UNHEARD: CeoVoiceUnheard = new Map();

/**
 * How much audio ahead of its words a transcript fragment arrives: the realtime endpoint sends
 * each a median 356 ms (0 to 612 ms) before its audio, and the server relays both in order.
 */
const TRANSCRIPT_LEAD_MS = 350;
/** No cut reaches this far back, so older fragments need no place. */
const KEPT_AUDIO_MS = 120_000;

export interface CeoVoiceHeard {
  /** Assistant audio as it arrives, in order. */
  readonly audio: (durationMs: number) => void;
  /** The session's bubbles after every change; new assistant text is placed in that audio. */
  readonly transcript: (bubbles: ReadonlyArray<CeoVoiceBubble>) => void;
  /** Playback stopped, and the last `unplayedMs` of the audio that arrived never played. */
  readonly cut: (unplayedMs: number) => void;
  readonly unheard: () => CeoVoiceUnheard;
}

/**
 * Which of the voice's words the user never heard. The transcript runs ahead of the audio, so a
 * bubble the user talked over holds words that never played: each new fragment is placed at the
 * audio received when it came, and a cut marks the fragments playback had not reached.
 */
export function createCeoVoiceHeard(): CeoVoiceHeard {
  let receivedMs = 0;
  // Fragments since the last cut: their bubble, where they start in it, and the audio before them.
  let fresh: Array<{ readonly turn: number; readonly at: number; readonly audioMs: number }> = [];
  const texts = new Map<number, string>();
  let unheard: CeoVoiceUnheard = NOTHING_UNHEARD;

  return {
    audio: (durationMs) => {
      receivedMs += durationMs;
    },
    transcript: (bubbles) => {
      const turns = new Set<number>();
      for (const bubble of bubbles) {
        if (bubble.speaker !== "assistant") continue;
        turns.add(bubble.turn);
        const seen = texts.get(bubble.turn)?.length ?? 0;
        if (bubble.text.length <= seen) continue;
        texts.set(bubble.turn, bubble.text);
        fresh.push({ turn: bubble.turn, at: seen, audioMs: receivedMs });
      }
      for (const turn of texts.keys()) if (!turns.has(turn)) texts.delete(turn);
      if (fresh.length > 256) {
        fresh = fresh.filter(
          (mark) => turns.has(mark.turn) && receivedMs - mark.audioMs < KEPT_AUDIO_MS,
        );
      }
      if ([...unheard.keys()].some((turn) => !turns.has(turn))) {
        unheard = new Map([...unheard].filter(([turn]) => turns.has(turn)));
      }
    },
    cut: (unplayedMs) => {
      const playedTo = receivedMs - unplayedMs;
      const cutFrom = new Map<number, number>();
      for (const mark of fresh) {
        if (cutFrom.has(mark.turn) || mark.audioMs + TRANSCRIPT_LEAD_MS <= playedTo) continue;
        cutFrom.set(mark.turn, mark.at);
      }
      fresh = [];
      const next = new Map(unheard);
      for (const [turn, at] of cutFrom) {
        const text = texts.get(turn) ?? "";
        const start = wordEnd(text, at);
        if (start < text.length) next.set(turn, [...(next.get(turn) ?? []), [start, text.length]]);
      }
      if (
        next.size !== unheard.size ||
        [...next].some(([turn, ranges]) => unheard.get(turn) !== ranges)
      ) {
        unheard = next;
      }
    },
    unheard: () => unheard,
  };
}

/** A word playback stopped inside was heard in part: it counts as heard. */
function wordEnd(text: string, at: number): number {
  let end = at;
  while (end > 0 && end < text.length && !/\s/u.test(text[end - 1]!) && !/\s/u.test(text[end]!)) {
    end += 1;
  }
  return end;
}

export interface CeoVoiceBubblePart {
  readonly text: string;
  readonly heard: boolean;
  /** Where it starts in the bubble's text. */
  readonly start: number;
}

/** The bubble's text split into what played and what never did, in order. */
export function ceoVoiceBubbleParts(
  text: string,
  ranges: ReadonlyArray<readonly [number, number]> | undefined,
): ReadonlyArray<CeoVoiceBubblePart> {
  if (ranges === undefined || ranges.length === 0) return [{ text, heard: true, start: 0 }];
  const parts: Array<CeoVoiceBubblePart> = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push({ text: text.slice(at, start), heard: true, start: at });
    if (end > start) parts.push({ text: text.slice(start, end), heard: false, start });
    at = Math.max(at, end);
  }
  if (at < text.length) parts.push({ text: text.slice(at), heard: true, start: at });
  return parts;
}
