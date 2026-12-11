import { OUTPUT_SILENCE_LEVEL } from "./voiceProtocol.ts";

/** Silence that ends a stretch of the voice's speech; shorter gaps fall between words. */
const STRETCH_PAUSE_MS = 300;
/** No audio at all for this long also ends a stretch (audio stalled up to 550 ms in testing). */
const AUDIO_GONE_MS = 1_000;
/** A gap this long between two words on the transcript's timeline (200 ms steps) is a pause. */
const TIMELINE_PAUSE_MS = 200;
/** A stretch's first word was transcribed up to 612 ms before its audio started in testing... */
const WORD_AHEAD_MS = 700;
/** ...and may come this long after it; a stretch is judged only this long after its last sound. */
const WORD_BEHIND_MS = 300;
/**
 * A stretch's audio ran 100 to 500 ms longer than its words' span on the timeline in testing. Off
 * by more, the audio holds a word the transcript does not, and none of it plays.
 */
const SPAN_SHORT_MS = 200;
const SPAN_LONG_MS = 700;
/** The word after a result may start this soon before the result's audio ends on the timeline. */
const NEXT_WORD_MARGIN_MS = 100;
/** Silence played after a result, so its last sound is not clipped. */
const TAIL_MS = 200;
/** A word can come in pieces ("Snooz", "ing"); with no new piece this long, it is complete. */
const WORD_OPEN_MS = 300;
/** The voice stops counting as saying the result when no word of it came this long. */
const SAYING_STALE_MS = 1_500;
const MAX_WORDS = 400;
const MAX_STRETCHES = 100;
/** The voice's audio kept while one result is checked. */
const MAX_BUFFER_MS = 30_000;

const UNITS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};
const TENS: Readonly<Record<string, number>> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};
const CONTRACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bcan't\b/g, "can not"],
  [/\bcannot\b/g, "can not"],
  [/\bwon't\b/g, "will not"],
  [/n't\b/g, " not"],
  [/'re\b/g, " are"],
  [/'ve\b/g, " have"],
  [/'ll\b/g, " will"],
  [/'m\b/g, " am"],
  [/'d\b/g, " would"],
  [/\blet's\b/g, "let us"],
  [/\b(it|that|there|here|what|where|who|he|she)'s\b/g, "$1 is"],
];

/** Number words as digits: "twenty-three" is 23, "one hundred" is 100, "two forty-five" is 2 45. */
function numbersAsDigits(tokens: ReadonlyArray<string>): Array<string> {
  const out: Array<string> = [];
  let value: number | null = null;
  let last: "unit" | "tens" | "scale" | null = null;
  const flush = () => {
    if (value !== null) out.push(String(value));
    value = null;
    last = null;
  };
  for (const token of tokens) {
    const unit = UNITS[token];
    const tens = TENS[token];
    if (tens !== undefined) {
      if (value !== null && last === "scale") value += tens;
      else {
        flush();
        value = tens;
      }
      last = "tens";
    } else if (unit !== undefined) {
      if (value !== null && ((last === "tens" && unit < 10) || last === "scale")) value += unit;
      else {
        flush();
        value = unit;
      }
      last = "unit";
    } else if (
      (token === "hundred" || token === "thousand") &&
      value !== null &&
      last !== "scale"
    ) {
      value *= token === "hundred" ? 100 : 1_000;
      last = "scale";
    } else {
      flush();
      out.push(token);
    }
  }
  flush();
  return out;
}

/**
 * A text's words as the relay compares them: lower case, no punctuation, contractions spelled
 * out, numbers and times as digits ("8:00 a.m." is 8 am), "#" as "number", and a sign kept.
 */
function matchWords(text: string): Array<string> {
  let spelled = text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/(\d)\s?([ap])\.?\s?m\b\.?/g, "$1 $2m")
    .replace(/\b([ap])\.\s?m\b\.?/g, "$1m")
    .replace(/\b(\d{1,2}):00\b/g, "$1")
    .replace(/\b(\d{1,2}):(\d{2})\b/g, "$1 $2")
    .replace(/#\s?(\d)/g, "number $1");
  for (const [pattern, replacement] of CONTRACTIONS)
    spelled = spelled.replace(pattern, replacement);
  const tokens =
    spelled.match(/(?<![a-z0-9])-\d+(?:\.\d+)?|\d+(?:\.\d+)?|[a-z]+(?:'[a-z]+)*/g) ?? [];
  return numbersAsDigits(tokens);
}

export interface RelayChunk {
  readonly pcm: string;
  readonly durationMs: number;
  readonly level: number;
}

/** What a transcript fragment, a chunk or a tick settled: the result's audio and words, once it plays. */
export interface RelayStep {
  readonly play: ReadonlyArray<RelayChunk>;
  /** The result's words as the transcript has them, to show the user; empty until it plays. */
  readonly shown: string;
}

interface Word {
  raw: string;
  norms: ReadonlyArray<string>;
  /** Its span on the endpoint's timeline. */
  readonly start: number;
  end: number;
  /** When its first and its last piece came. */
  readonly firstAt: number;
  at: number;
  /** No more pieces can join it. */
  closed: boolean;
}

/** Speech between two pauses, placed in the voice's audio, which carries no timestamps. */
interface Stretch {
  /** When its first loud chunk came. */
  readonly firstAt: number;
  readonly startPos: number;
  endPos: number;
  lastLoudAt: number;
  closed: boolean;
}

interface Buffered extends RelayChunk {
  readonly pos: number;
}

interface Match {
  readonly expected: ReadonlyArray<string>;
  readonly startedAt: number;
  /** Speech that started before the result went in, such as a guess under way, never plays. */
  readonly fromPos: number;
  played: boolean;
  /** The words that played, and windows of words already turned down. */
  span: readonly [number, number] | null;
  readonly rejected: Set<string>;
  /** Why each saying of it was turned down, in order. */
  readonly whys: Array<string>;
}

export interface ResultRelay {
  /** Whether a result is being checked; when not, the voice's audio is relayed as before. */
  readonly matching: boolean;
  /** Whether the voice is saying the result word for word right now, before it all played. */
  saying(nowMs: number): boolean;
  /** Whether the result played. */
  said(): boolean;
  /** How long the voice has been quiet; a word counts as speech from its transcript on. */
  quietFor(nowMs: number): number;
  /** What the voice said since the result went in, what played, and why it did not. */
  heard(): Readonly<Record<string, string | number | boolean | null>>;
  /** Plays only `result`, once the voice said all of it; false for a result without words. */
  start(result: string, nowMs: number): boolean;
  stop(): void;
  /** A new connection: its audio and timeline start again. */
  reset(): void;
  /** One chunk of the voice's audio; null when no result is being checked. */
  audio(chunk: RelayChunk, nowMs: number): RelayStep | null;
  /** One transcript fragment and its span on the timeline; null when no result is being checked. */
  text(
    fragment: { readonly text: string; readonly start: number; readonly end: number },
    nowMs: number,
  ): RelayStep | null;
  /** Completes words and stretches that time has ended, and plays the result once it may. */
  tick(nowMs: number): RelayStep;
}

const NOTHING: RelayStep = { play: [], shown: "" };

/**
 * D17: while Claude's result is read, the voice's speech reaches the user only once it said the
 * whole result, alone between two pauses, and then only the stretches of audio that hold exactly
 * those words. Anything less plays nothing. Its price: a result plays once it was all said.
 */
export function makeResultRelay(): ResultRelay {
  let pos = 0;
  let quietMs = STRETCH_PAUSE_MS;
  let lastChunkAt = Number.NEGATIVE_INFINITY;
  let wordAt = Number.NEGATIVE_INFINITY;
  let words: Array<Word> = [];
  let base = 0;
  let stretches: Array<Stretch> = [];
  let chunks: Array<Buffered> = [];
  let bufferedMs = 0;
  let match: Match | null = null;

  const end = () => base + words.length;
  const word = (index: number): Word | undefined => words[index - base];

  /** Whether word `index` starts an utterance: the first word, or one after a pause. */
  const startsUtterance = (index: number): boolean => {
    const current = word(index);
    if (current === undefined) return false;
    const before = word(index - 1);
    return before === undefined || current.start - before.end >= TIMELINE_PAUSE_MS;
  };

  /**
   * The utterance each stretch begins with: the one whose first word was transcribed as it
   * started, after the utterance of the stretch before. Null when none or two could be.
   */
  const pairAll = () => {
    let after = base - 1;
    return stretches.map((stretch) => {
      const candidates: Array<number> = [];
      for (let index = after + 1; index < end(); index += 1) {
        const candidate = word(index);
        if (candidate === undefined || !startsUtterance(index)) continue;
        const lead = stretch.firstAt - candidate.firstAt;
        if (lead <= WORD_AHEAD_MS && lead >= -WORD_BEHIND_MS) candidates.push(index);
      }
      // Whichever it is, the next stretch begins later than the first of them.
      after = candidates[0] ?? after;
      return { stretch, utterance: candidates.length === 1 ? after : null };
    });
  };

  /** How many complete words from `from` say exactly the result; 0 when they do not. */
  const resultFrom = (from: number, expected: ReadonlyArray<string>): number => {
    let at = 0;
    for (let index = from; index < end(); index += 1) {
      const heard = word(index);
      if (heard === undefined || !heard.closed) return 0;
      for (const norm of heard.norms) {
        if (expected[at] !== norm) return 0;
        at += 1;
      }
      if (at === expected.length) return index - from + 1;
    }
    return 0;
  };

  /** Whether the words from `from` on say the start of the result, the newest perhaps in part. */
  const prefixFrom = (from: number, expected: ReadonlyArray<string>): boolean => {
    let at = 0;
    for (let index = from; index < end(); index += 1) {
      const heard = word(index);
      if (heard === undefined) return false;
      const partial = !heard.closed && index === end() - 1;
      for (const [part, norm] of heard.norms.entries()) {
        const wanted = expected[at];
        if (wanted === undefined) return false;
        const piece = partial && part === heard.norms.length - 1 && wanted.startsWith(norm);
        if (wanted !== norm && !piece) return false;
        at += 1;
      }
    }
    return at > 0;
  };

  /**
   * The audio of words `from` to `to`, which say the result: each stretch from the one its first
   * word starts must start one of its utterances, in order, and last as long as the words it
   * holds, and the word after must lie past the last. Null while that cannot be told yet.
   */
  const audioFor = (
    from: number,
    to: number,
    current: Match,
    nowMs: number,
  ): { readonly startPos: number; readonly endPos: number } | string | null => {
    let lastStart = from;
    for (let index = from; index <= to; index += 1) if (startsUtterance(index)) lastStart = index;
    const latest = word(lastStart);
    if (latest === undefined || nowMs - latest.firstAt < WORD_AHEAD_MS) return null;
    const paired = pairAll();
    const firstIndex = paired.findIndex(({ utterance }) => utterance === from);
    const lastIndex = paired.findLastIndex(
      ({ utterance }) => utterance !== null && utterance >= from && utterance <= to,
    );
    const opening = paired[firstIndex];
    const closing = paired[lastIndex];
    if (opening === undefined || closing === undefined) return "no stretch of audio starts with it";
    if (opening.stretch.startPos < current.fromPos) return "it started before the result went in";
    if (!closing.stretch.closed || nowMs - closing.stretch.lastLoudAt < WORD_BEHIND_MS) return null;
    // A word transcribed after the stretch before had ended is in this one, ahead of the result.
    const before = word(from - 1);
    const prior = paired[firstIndex - 1]?.stretch;
    if (
      before !== undefined &&
      (prior === undefined || before.firstAt > prior.lastLoudAt + WORD_BEHIND_MS)
    ) {
      return "the word before it may be in its audio";
    }
    // The word after it has a stretch of its own, so it is not in the result's.
    const afterOwn = paired[lastIndex + 1]?.utterance === to + 1;
    let previous = from - 1;
    for (let index = firstIndex; index <= lastIndex; index += 1) {
      const entry = paired[index];
      if (entry === undefined || entry.utterance === null || entry.utterance <= previous) {
        return "a stretch inside it is not one of its utterances";
      }
      previous = entry.utterance;
      const following = paired[index + 1]?.utterance ?? null;
      const lastWord = index === lastIndex || following === null ? to : following - 1;
      const opens = word(entry.utterance);
      const ends = word(lastWord);
      if (opens === undefined || ends === undefined) return "its words are gone";
      const offset = entry.stretch.startPos - opens.start;
      const extra = entry.stretch.endPos - offset - ends.end;
      if (extra < -SPAN_SHORT_MS || extra > SPAN_LONG_MS) {
        return `its audio runs ${Math.round(extra)} ms off its words`;
      }
      const after = word(to + 1);
      if (
        index === lastIndex &&
        after !== undefined &&
        !afterOwn &&
        after.start + NEXT_WORD_MARGIN_MS < entry.stretch.endPos - offset
      ) {
        return "the next word is in its audio";
      }
    }
    const startPos = opening.stretch.startPos;
    if ((chunks[0]?.pos ?? Number.POSITIVE_INFINITY) > startPos) return "its audio is gone";
    return { startPos, endPos: closing.stretch.endPos };
  };

  /** Plays the result once a window of words says it and its audio checks out. */
  const settle = (nowMs: number): RelayStep => {
    const current = match;
    if (current === null || current.played) return NOTHING;
    for (let from = base; from < end(); from += 1) {
      const heard = word(from);
      if (heard === undefined || heard.firstAt < current.startedAt || !startsUtterance(from)) {
        continue;
      }
      const length = resultFrom(from, current.expected);
      if (length === 0) continue;
      const to = from + length - 1;
      const key = `${from}:${to}`;
      if (current.rejected.has(key)) continue;
      const after = word(to + 1);
      const found =
        after !== undefined && !startsUtterance(to + 1)
          ? "the voice ran on into more words"
          : audioFor(from, to, current, nowMs);
      if (found === null) continue;
      if (typeof found === "string") {
        current.rejected.add(key);
        current.whys.push(found);
        continue;
      }
      const play = chunks
        .filter((chunk) => chunk.pos >= found.startPos && chunk.pos < found.endPos + TAIL_MS)
        .map(({ pcm, durationMs, level }) => ({ pcm, durationMs, level }));
      current.played = true;
      current.span = [from, to];
      chunks = [];
      bufferedMs = 0;
      const shown = words
        .slice(from - base, to - base + 1)
        .map((said) => said.raw)
        .join(" ");
      return { play, shown: ` ${shown}` };
    }
    return NOTHING;
  };

  const closeStretch = () => {
    const open = stretches.at(-1);
    if (open !== undefined) open.closed = true;
  };

  /** Completes the newest word once no more pieces of it can come. */
  const closeNewest = (nowMs: number) => {
    const newest = word(end() - 1);
    if (newest !== undefined && !newest.closed && nowMs - newest.at >= WORD_OPEN_MS) {
      newest.closed = true;
    }
  };

  return {
    get matching() {
      return match !== null;
    },
    saying(nowMs) {
      const current = match;
      if (current === null || current.played) return false;
      const newest = word(end() - 1);
      if (newest === undefined || nowMs - newest.at > SAYING_STALE_MS) return false;
      for (let from = end() - 1; from >= base; from -= 1) {
        const heard = word(from);
        if (heard === undefined || heard.firstAt < current.startedAt) return false;
        if (startsUtterance(from) && prefixFrom(from, current.expected)) return true;
      }
      return false;
    },
    said() {
      return match !== null && match.played;
    },
    quietFor(nowMs) {
      const audioQuiet = nowMs - lastChunkAt >= AUDIO_GONE_MS ? nowMs - lastChunkAt : quietMs;
      return Math.min(audioQuiet, nowMs - wordAt - WORD_AHEAD_MS);
    },
    heard() {
      const current = match;
      const since =
        current === null ? [] : words.filter((said) => said.firstAt >= current.startedAt);
      const span = current?.span ?? null;
      return {
        said: since.map((said) => said.raw).join(" "),
        played:
          span === null
            ? ""
            : words
                .slice(span[0] - base, span[1] - base + 1)
                .map((said) => said.raw)
                .join(" "),
        notPlayed: current === null ? null : current.whys.join("; "),
        quietMs,
      };
    },
    start(result, nowMs) {
      const expected = matchWords(result);
      chunks = [];
      bufferedMs = 0;
      match =
        expected.length === 0
          ? null
          : {
              expected,
              startedAt: nowMs,
              fromPos: pos,
              played: false,
              span: null,
              rejected: new Set(),
              whys: [],
            };
      return match !== null;
    },
    stop() {
      match = null;
      chunks = [];
      bufferedMs = 0;
    },
    reset() {
      pos = 0;
      quietMs = STRETCH_PAUSE_MS;
      lastChunkAt = Number.NEGATIVE_INFINITY;
      wordAt = Number.NEGATIVE_INFINITY;
      words = [];
      base = 0;
      stretches = [];
      chunks = [];
      bufferedMs = 0;
      match = null;
    },
    audio(chunk, nowMs) {
      const at = pos;
      pos += chunk.durationMs;
      lastChunkAt = nowMs;
      if (chunk.level >= OUTPUT_SILENCE_LEVEL) {
        const open = stretches.at(-1);
        if (open === undefined || open.closed) {
          stretches.push({
            firstAt: nowMs,
            startPos: at,
            endPos: at + chunk.durationMs,
            lastLoudAt: nowMs,
            closed: false,
          });
          if (stretches.length > MAX_STRETCHES) stretches.shift();
        } else {
          open.endPos = at + chunk.durationMs;
          open.lastLoudAt = nowMs;
        }
        quietMs = 0;
      } else {
        quietMs += chunk.durationMs;
        if (quietMs >= STRETCH_PAUSE_MS) closeStretch();
      }
      if (match === null) return null;
      if (!match.played) {
        chunks.push({ pcm: chunk.pcm, durationMs: chunk.durationMs, level: chunk.level, pos: at });
        bufferedMs += chunk.durationMs;
        while (bufferedMs > MAX_BUFFER_MS) bufferedMs -= chunks.shift()?.durationMs ?? bufferedMs;
      }
      closeNewest(nowMs);
      return settle(nowMs);
    },
    text(fragment, nowMs) {
      if (fragment.text.trim() !== "") wordAt = nowMs;
      const continues = !/^\s/.test(fragment.text);
      for (const [index, raw] of fragment.text.split(/\s+/).entries()) {
        if (raw === "") continue;
        const newest = word(end() - 1);
        const norms = matchWords(raw);
        if (
          newest !== undefined &&
          !newest.closed &&
          (norms.length === 0 || (index === 0 && continues))
        ) {
          // The rest of a word that came in pieces, or punctuation after it.
          newest.raw += raw;
          newest.norms = matchWords(newest.raw);
          newest.end = Math.max(newest.end, fragment.end);
          newest.at = nowMs;
        } else {
          if (newest !== undefined) newest.closed = true;
          words.push({
            raw,
            norms,
            start: fragment.start,
            end: fragment.end,
            firstAt: nowMs,
            at: nowMs,
            closed: false,
          });
        }
      }
      const newest = word(end() - 1);
      // A space or punctuation after a word ends it, but "a." may still get its "m.".
      if (
        newest !== undefined &&
        (/\s$/.test(fragment.text) ||
          (/[.,!?;:]$/.test(newest.raw) && !/(^|[^a-z])[ap]\.$/i.test(newest.raw)))
      ) {
        newest.closed = true;
      }
      while (words.length > MAX_WORDS) {
        words.shift();
        base += 1;
      }
      return match === null ? null : settle(nowMs);
    },
    tick(nowMs) {
      closeNewest(nowMs);
      const open = stretches.at(-1);
      if (open !== undefined && !open.closed && nowMs - lastChunkAt >= AUDIO_GONE_MS) {
        open.closed = true;
      }
      return settle(nowMs);
    },
  };
}
