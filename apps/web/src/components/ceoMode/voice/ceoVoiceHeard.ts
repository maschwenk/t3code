import type { CeoVoiceBubble } from "@t3tools/client-runtime/ceo-voice";

/** Per assistant bubble turn, the `[start, end)` character ranges that never played. */
export type CeoVoiceUnheard = ReadonlyMap<number, ReadonlyArray<readonly [number, number]>>;

export const NOTHING_UNHEARD: CeoVoiceUnheard = new Map();

/**
 * How much audio ahead of its words a transcript fragment can arrive: the realtime endpoint sends
 * each up to 612 ms (median 356 ms) before its audio. A fragment's words are over once this much
 * audio has followed the next fragment.
 */
const MAX_TEXT_LEAD_MS = 1_000;
/** Fragments waiting for a verdict; older ones are long played and count as heard. */
const MAX_PENDING = 512;

export interface CeoVoiceHeard {
  /** Assistant audio as it arrives, in order: `played` false when the speakers refused it. */
  readonly audio: (durationMs: number, played: boolean) => void;
  /** The session's bubbles after every change; each new piece of assistant text is noted. */
  readonly transcript: (bubbles: ReadonlyArray<CeoVoiceBubble>) => void;
  /**
   * Playback stopped, and the last `unplayedMs` of the audio that arrived never played. `ended`:
   * nothing more of this answer will come (the user talked over it, or the stream ended).
   */
  readonly cut: (unplayedMs: number, ended: boolean) => void;
  readonly unheard: () => CeoVoiceUnheard;
}

interface Fragment {
  readonly turn: number;
  /** Where it starts in its bubble's text. */
  readonly at: number;
  /** Its words start no earlier in the audio: the previous fragment came first. */
  readonly from: number;
  /** Its words are over by here in the audio; null until the next fragment arrives. */
  until: number | null;
}

/**
 * Which of the voice's words the user provably never heard. The endpoint sends a fragment's text
 * ahead of its audio, and a confirmed result can come after its audio, so a fragment's words lie
 * between the previous fragment's arrival and the next one's plus the lead. A fragment is dimmed
 * only when every bit of audio there never played: a guess would mark heard words unheard.
 */
export function createCeoVoiceHeard(): CeoVoiceHeard {
  let receivedMs = 0;
  let lastFragmentMs = 0;
  // In order and merged: stretches of the received audio that never played.
  let dropped: Array<[number, number]> = [];
  let pending: Array<Fragment> = [];
  const texts = new Map<number, string>();
  const ranges = new Map<number, Array<[number, number]>>();
  let unheard: CeoVoiceUnheard = NOTHING_UNHEARD;

  const publish = () => {
    unheard = new Map(
      [...ranges]
        .filter(([, spans]) => spans.length > 0)
        .map(([turn, spans]) => [turn, spans.map(([start, end]) => [start, end] as const)]),
    );
  };

  const drop = (start: number, end: number) => {
    if (end <= start) return;
    const merged: Array<[number, number]> = [];
    for (const span of [...dropped, [start, end] as [number, number]].sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last !== undefined && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
      else merged.push([span[0], span[1]]);
    }
    dropped = merged;
  };

  // No audio in the stretch at all: whatever words it held never had any to play.
  const neverPlayed = (start: number, end: number) =>
    end <= start || dropped.some(([from, to]) => from <= start && end <= to);

  const markUnheard = (fragment: Fragment, end: number) => {
    const text = texts.get(fragment.turn) ?? "";
    const spans = ranges.get(fragment.turn) ?? [];
    const last = spans.at(-1);
    if (last !== undefined && last[1] === fragment.at) {
      last[1] = Math.max(last[1], end);
    } else {
      const start = wordEnd(text, fragment.at);
      if (start >= end) return false;
      spans.push([start, end]);
    }
    ranges.set(fragment.turn, spans);
    return true;
  };

  /** Judges each fragment whose stretch of audio is over, or all of them once the answer ended. */
  const settle = (ended: boolean) => {
    let changed = false;
    let index = 0;
    for (; index < pending.length; index++) {
      const fragment = pending[index]!;
      const over = fragment.until !== null && fragment.until <= receivedMs;
      if (!over && !ended) break;
      const end = over ? fragment.until! : receivedMs;
      if (!neverPlayed(fragment.from, end)) continue;
      const next = pending.slice(index + 1).find((other) => other.turn === fragment.turn);
      const textEnd = next?.at ?? texts.get(fragment.turn)?.length ?? fragment.at;
      if (markUnheard(fragment, textEnd)) changed = true;
    }
    pending = pending.slice(index);
    const oldest = Math.min(lastFragmentMs, ...pending.map((fragment) => fragment.from));
    dropped = dropped.filter(([, end]) => end > oldest);
    if (changed) publish();
  };

  return {
    audio: (durationMs, played) => {
      if (!played) drop(receivedMs, receivedMs + durationMs);
      receivedMs += durationMs;
      // A refused chunk is a cut of its own: everything before it played or was dropped.
      if (!played) settle(false);
    },
    transcript: (bubbles) => {
      const turns = new Set<number>();
      for (const bubble of bubbles) {
        if (bubble.speaker !== "assistant") continue;
        turns.add(bubble.turn);
        const seen = texts.get(bubble.turn)?.length ?? 0;
        if (bubble.text.length <= seen) continue;
        texts.set(bubble.turn, bubble.text);
        const previous = pending.at(-1);
        if (previous !== undefined && previous.until === null) {
          previous.until = receivedMs + MAX_TEXT_LEAD_MS;
        }
        pending.push({ turn: bubble.turn, at: seen, from: lastFragmentMs, until: null });
        lastFragmentMs = receivedMs;
      }
      let forgot = false;
      for (const turn of texts.keys()) {
        if (turns.has(turn)) continue;
        texts.delete(turn);
        if (ranges.delete(turn)) forgot = true;
      }
      pending = pending.filter((fragment) => turns.has(fragment.turn)).slice(-MAX_PENDING);
      if (forgot) publish();
    },
    cut: (unplayedMs, ended) => {
      if (unplayedMs > 0) drop(Math.max(0, receivedMs - unplayedMs), receivedMs);
      settle(ended);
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
