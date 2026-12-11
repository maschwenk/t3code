import { OUTPUT_SILENCE_LEVEL } from "./voiceProtocol.ts";

/** Silence that ends a stretch of the voice's speech; shorter gaps fall between words. */
const STRETCH_PAUSE_MS = 300;
/** How far a word's place can be off inside a stretch; a cut inside one leaves this much room. */
const CUT_MARGIN_MS = 200;
/** How long a chunk waits for the words it carries before it is dropped. */
const WORDS_WAIT_MS = 500;
/** Speech this far past the last word heard waits for the transcript to catch up. */
const TRANSCRIPT_BEHIND_MS = 600;
/** A word can come in pieces ("Snooz", "ing"); with no new piece this long, it is complete. */
const WORD_OPEN_MS = 300;
/** Once the last word of the result came this long ago, its audio has surely played. */
const SAID_FALLBACK_MS = 2_500;
/** A word's transcript comes up to this long before its audio: 612 ms at most in testing. */
const WORD_AHEAD_MS = 700;
const MAX_WORDS = 400;

const NUMBERS: Readonly<Record<string, string>> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  sixty: "60",
  hundred: "100",
};

/** A text's words as the relay compares them: lower case, no punctuation, numbers as digits. */
/**
 * How many of the result's words from `from` on make up `norm`, or 0: the transcript sometimes
 * runs two together ("at9" for "at 9").
 */
function covers(expected: ReadonlyArray<string>, from: number, norm: string): number {
  let joined = "";
  for (const [offset, word] of expected.slice(from).entries()) {
    joined += word;
    if (joined === norm) return offset + 1;
    if (joined.length >= norm.length) return 0;
  }
  return 0;
}

function matchWords(text: string): Array<string> {
  const words =
    text
      .toLowerCase()
      .replace(/’/g, "'")
      .replace(/\b([ap])\.\s?m\b\.?/g, "$1m")
      .match(/[a-z0-9']+/g) ?? [];
  return words.map((word) => NUMBERS[word] ?? word);
}

export interface RelayChunk {
  readonly pcm: string;
  readonly durationMs: number;
  readonly level: number;
}

export interface RelayDecision extends RelayChunk {
  readonly relay: boolean;
}

/** What a transcript fragment, an acknowledgement or a tick settled: chunks, and words to show. */
export interface RelayStep {
  readonly decided: ReadonlyArray<RelayDecision>;
  /** The result's words, as the transcript has them, to show the user. */
  readonly shown: string;
}

type Label = "pending" | "other" | "result";
type Phase = "before" | "inside" | "after" | "diverged";

interface Word {
  raw: string;
  norms: ReadonlyArray<string>;
  /** On the endpoint's session timeline. */
  readonly start: number;
  /** When its last piece came. */
  at: number;
  /** No more pieces can join it. */
  closed: boolean;
  label: Label;
}

/** A stretch of speech in the voice's audio, pinned to its first word once that word is heard. */
interface Stretch {
  readonly startPos: number;
  endPos: number;
  /** Position in the audio stream minus position on the timeline. */
  offset: number | null;
  first: number | null;
}

interface Waiting extends RelayChunk {
  readonly pos: number;
  readonly at: number;
  readonly stretch: Stretch | null;
}

interface Match {
  readonly expected: ReadonlyArray<string>;
  phase: Phase;
  matched: number;
  /** The first word heard since the result went to the voice, and the first not labeled yet. */
  readonly from: number;
  next: number;
  lastResult: number | null;
  lastResultAt: number | null;
  /** The latest word whose audio has been relayed or dropped. */
  reached: number;
}

export interface ResultRelay {
  /** Whether a result is being matched; when not, the voice's audio is relayed as before. */
  readonly matching: boolean;
  /** Whether the voice started saying the result word for word. */
  readonly started: boolean;
  /**
   * How long the voice has been quiet, in ms. A word counts as speech from its transcript on:
   * its audio can follow `WORD_AHEAD_MS` later.
   */
  quietFor(nowMs: number): number;
  /** The whole result was heard and its last word has played out. */
  said(nowMs: number): boolean;
  /** Everything the voice said since the result went to it, the part relayed, and why. */
  heard(): Readonly<Record<string, string | number | null>>;
  /** Starts relaying only `result`'s words. */
  start(result: string): void;
  stop(): void;
  /** A new connection: its audio and timeline start again. */
  reset(): void;
  /** One chunk of the voice's audio; null when no result is being matched. */
  audio(chunk: RelayChunk, nowMs: number): ReadonlyArray<RelayDecision> | null;
  /** One transcript fragment; null when no result is being matched. */
  text(
    fragment: { readonly text: string; readonly start: number },
    nowMs: number,
  ): RelayStep | null;
  /** Completes words and decides chunks that waited too long for theirs. */
  tick(nowMs: number): RelayStep;
}

const NOTHING: RelayStep = { decided: [], shown: "" };

/**
 * D17: while Claude's result is read, relays only the voice's speech whose words are the result's.
 * Its transcript comes a few hundred ms before the audio and is placed on the session timeline;
 * the audio is not, and drifts from it between replies, so each stretch is pinned to its first word.
 */
export function makeResultRelay(): ResultRelay {
  let pos = 0;
  let quietMs = STRETCH_PAUSE_MS;
  let wordAt = Number.NEGATIVE_INFINITY;
  let stretch: Stretch | null = null;
  let previous: Stretch | null = null;
  let words: Array<Word> = [];
  let base = 0;
  let claimed = 0;
  let waiting: Array<Waiting> = [];
  let match: Match | null = null;

  const end = () => base + words.length;
  const word = (index: number): Word | undefined => words[index - base];

  /** The stretch's first word is the first one no earlier stretch holds. */
  const pin = (current: Stretch) => {
    let index = Math.max(claimed, base);
    const before = previous;
    if (before !== null && before.offset !== null) {
      for (;;) {
        const candidate = word(index);
        if (candidate === undefined || candidate.start + before.offset >= before.endPos + 100)
          break;
        index += 1;
      }
    }
    claimed = index;
    const first = word(index);
    if (first === undefined) return;
    current.first = index;
    current.offset = current.startPos - first.start;
  };

  const step = (current: Match, norm: string): boolean => {
    if (current.phase === "inside") {
      const taken = covers(current.expected, current.matched, norm);
      if (taken > 0) {
        current.matched += taken;
        if (current.matched === current.expected.length) current.phase = "after";
        return true;
      }
    } else if (current.phase === "after") {
      return false;
    }
    // Before the result, after a divergence, or reading it again: it starts at its first word.
    const taken = covers(current.expected, 0, norm);
    if (taken > 0) {
      current.matched = taken;
      current.phase = taken === current.expected.length ? "after" : "inside";
      return true;
    }
    if (current.phase === "inside") current.phase = "diverged";
    return false;
  };

  /**
   * Labels every complete word; returns the result words among them. A guess that is the result
   * word for word is relayed too: only the result's words, in order, ever are.
   */
  const label = (nowMs: number): string => {
    const current = match;
    if (current === null) return "";
    let shown = "";
    for (; current.next < end(); current.next += 1) {
      const heard = word(current.next);
      if (heard === undefined) continue;
      if (!heard.closed) break;
      let ok = heard.norms.length > 0;
      for (const norm of heard.norms) ok = step(current, norm) && ok;
      heard.label = ok && current.phase !== "diverged" ? "result" : "other";
      if (heard.label === "result") {
        shown += ` ${heard.raw}`;
        if (current.phase === "after" && current.lastResult === null) {
          current.lastResult = current.next;
          current.lastResultAt = nowMs;
        }
      }
    }
    return shown;
  };

  /** Which word of its stretch a speech chunk carries: the last one that starts before its middle. */
  const carrier = (span: Stretch, from: number, durationMs: number): number => {
    const middle = from + durationMs / 2;
    let cover = -1;
    for (let index = Math.max(span.first ?? end(), base); index < end(); index += 1) {
      const heard = word(index);
      if (heard === undefined || heard.start > middle) break;
      cover = index;
    }
    return cover;
  };

  const judge = (chunk: Waiting, nowMs: number): "relay" | "drop" | "wait" => {
    const span = chunk.stretch;
    // Silence: the output relay keeps it only as a pause right after relayed speech.
    if (span === null) return "relay";
    const late = nowMs - chunk.at >= WORDS_WAIT_MS;
    if (span.offset === null || span.first === null) return late ? "drop" : "wait";
    const from = chunk.pos - span.offset;
    const cover = carrier(span, from, chunk.durationMs);
    const carried = word(cover);
    const newest = word(end() - 1);
    if (carried === undefined || newest === undefined) return late ? "drop" : "wait";
    if (!late && newest.start < from + chunk.durationMs / 2 - TRANSCRIPT_BEHIND_MS) return "wait";
    if (carried.label === "pending" && !late) return "wait";
    if (match !== null && cover > match.reached) match.reached = cover;
    if (carried.label !== "result") return "drop";
    // A result word: inside one stretch, keep clear of the words beside it that are not.
    const prior = cover > span.first ? word(cover - 1) : undefined;
    if (prior !== undefined && prior.label !== "result" && from < carried.start + CUT_MARGIN_MS) {
      return "drop";
    }
    const following = word(cover + 1);
    if (
      following !== undefined &&
      following.label !== "result" &&
      following.start - CUT_MARGIN_MS < from + chunk.durationMs
    ) {
      return following.label === "pending" && !late ? "wait" : "drop";
    }
    return "relay";
  };

  const drain = (nowMs: number): Array<RelayDecision> => {
    const decided: Array<RelayDecision> = [];
    for (;;) {
      const chunk = waiting[0];
      if (chunk === undefined) break;
      const verdict = judge(chunk, nowMs);
      if (verdict === "wait") break;
      waiting.shift();
      decided.push({
        pcm: chunk.pcm,
        durationMs: chunk.durationMs,
        level: chunk.level,
        relay: verdict === "relay",
      });
    }
    return decided;
  };

  const trim = () => {
    const keep = Math.min(claimed, match?.next ?? claimed, stretch?.first ?? claimed);
    while (words.length > MAX_WORDS && base < keep) {
      words.shift();
      base += 1;
    }
  };

  /** Closes the newest word once no more pieces can come for it. */
  const closeNewest = (nowMs: number) => {
    const newest = word(end() - 1);
    if (newest !== undefined && !newest.closed && nowMs - newest.at >= WORD_OPEN_MS) {
      newest.closed = true;
    }
  };

  const settle = (nowMs: number): RelayStep => {
    if (match === null) return NOTHING;
    const shown = label(nowMs);
    return { shown, decided: drain(nowMs) };
  };

  return {
    get matching() {
      return match !== null;
    },
    get started() {
      return match !== null && (match.phase === "inside" || match.phase === "after");
    },
    quietFor(nowMs) {
      return Math.min(quietMs, nowMs - wordAt - WORD_AHEAD_MS);
    },
    said(nowMs) {
      const current = match;
      if (current === null || current.lastResult === null || current.lastResultAt === null) {
        return false;
      }
      if (waiting.length > 0 || quietMs < STRETCH_PAUSE_MS) return false;
      // Its words come before their audio: the last one must have played before the pause counts.
      return (
        current.reached >= current.lastResult || nowMs - current.lastResultAt >= SAID_FALLBACK_MS
      );
    },
    heard() {
      const since = match === null ? [] : words.slice(Math.max(match.from - base, 0));
      return {
        said: since.map((heard) => heard.raw).join(" "),
        relayed: since
          .filter((heard) => heard.label === "result")
          .map((heard) => heard.raw)
          .join(" "),
        phase: match?.phase ?? null,
        matched: match === null ? null : `${match.matched}/${match.expected.length}`,
        // How far the judged audio got past the result's last word; below 0, it has not played yet.
        pastLastWord:
          match === null || match.lastResult === null ? null : match.reached - match.lastResult,
        quietMs,
        waiting: waiting.length,
      };
    },
    start(result) {
      const expected = matchWords(result);
      match =
        expected.length === 0
          ? null
          : {
              expected,
              phase: "before",
              matched: 0,
              from: end(),
              next: end(),
              lastResult: null,
              lastResultAt: null,
              reached: -1,
            };
      waiting = [];
    },
    stop() {
      match = null;
      waiting = [];
    },
    reset() {
      pos = 0;
      quietMs = STRETCH_PAUSE_MS;
      wordAt = Number.NEGATIVE_INFINITY;
      stretch = null;
      previous = null;
      words = [];
      base = 0;
      claimed = 0;
      waiting = [];
      match = null;
    },
    audio(chunk, nowMs) {
      const at = pos;
      pos += chunk.durationMs;
      const speech = chunk.level >= OUTPUT_SILENCE_LEVEL;
      if (speech) {
        if (stretch === null || quietMs >= STRETCH_PAUSE_MS) {
          previous = stretch;
          stretch = { startPos: at, endPos: at + chunk.durationMs, offset: null, first: null };
          pin(stretch);
        } else {
          stretch.endPos = at + chunk.durationMs;
        }
        quietMs = 0;
      } else {
        quietMs += chunk.durationMs;
      }
      if (match === null) return null;
      waiting.push({ ...chunk, pos: at, at: nowMs, stretch: speech ? stretch : null });
      return drain(nowMs);
    },
    text(fragment, nowMs) {
      if (fragment.text.trim() !== "") wordAt = nowMs;
      const pieces = fragment.text.split(/\s+/);
      const continues = !/^\s/.test(fragment.text);
      for (const [index, raw] of pieces.entries()) {
        if (raw === "") continue;
        const newest = word(end() - 1);
        const punctuation = matchWords(raw).length === 0;
        if (newest !== undefined && (punctuation || (index === 0 && continues && !newest.closed))) {
          // The rest of a word that came in pieces, or punctuation, which belongs to the word before.
          newest.raw += raw;
          newest.norms = matchWords(newest.raw);
          newest.at = nowMs;
        } else {
          if (newest !== undefined) newest.closed = true;
          words.push({
            raw,
            norms: matchWords(raw),
            start: fragment.start,
            at: nowMs,
            closed: false,
            label: match === null ? "other" : "pending",
          });
        }
      }
      const newest = word(end() - 1);
      // Punctuation ends a word; one without is complete once its next piece is overdue.
      if (newest !== undefined && /[.,!?;:]$/.test(newest.raw)) newest.closed = true;
      if (stretch !== null && stretch.offset === null) pin(stretch);
      trim();
      return match === null ? null : settle(nowMs);
    },
    tick(nowMs) {
      closeNewest(nowMs);
      return settle(nowMs);
    },
  };
}
