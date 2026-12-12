import { OUTPUT_SILENCE_LEVEL } from "./voiceProtocol.ts";

/** Silence that ends a stretch of the voice's speech; shorter gaps fall between words. */
const STRETCH_PAUSE_MS = 300;
/** No audio at all for this long also ends a stretch (audio stalled up to 550 ms in testing). */
const AUDIO_GONE_MS = 1_000;
/** A gap this long between two words on the transcript's timeline (200 ms steps) is a pause. */
const TIMELINE_PAUSE_MS = 200;
/** A word's audio started up to 612 ms after its transcript arrived in testing... */
const WORD_AHEAD_MS = 700;
/** ...and is taken to start at most this long before it. */
const WORD_BEHIND_MS = 300;
/**
 * A stretch's audio ran 0 to 500 ms longer than its words' span on the timeline in testing, which
 * steps 200 ms. Off by more, the audio holds a word the transcript does not, or lacks one.
 */
const SPAN_SHORT_MS = 200;
const SPAN_LONG_MS = 700;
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
 * out, numbers and times as digits ("8:00 a.m." is 8 am), "#" as "number", and a sign kept, even
 * one apart from its number ("- 5" is -5).
 */
function matchWords(text: string): Array<string> {
  let spelled = text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/−/g, "-")
    .replace(/(^|\s)-\s+(?=\d)/g, "$1-")
    .replace(/(\d)\s?([ap])\.?\s?m\b\.?/g, "$1 $2m")
    .replace(/\b([ap])\.\s?m\b\.?/g, "$1m")
    .replace(/\b(\d{1,2}):00\b/g, "$1")
    .replace(/\b(\d{1,2}):(\d{2})\b/g, "$1 $2")
    .replace(/#\s?(\d)/g, "number $1");
  for (const [pattern, replacement] of CONTRACTIONS)
    spelled = spelled.replace(pattern, replacement);
  const tokens = spelled.match(/(?<!\d)-\d+(?:\.\d+)?|\d+(?:\.\d+)?|[a-z]+(?:'[a-z]+)*/g) ?? [];
  return numbersAsDigits(tokens);
}

/** Whether `tokens`, all but a last one that later words may still change, start `expected`. */
const leadsInto = (tokens: ReadonlyArray<string>, expected: ReadonlyArray<string>) =>
  tokens.length <= expected.length &&
  tokens.every((token, at) => at === tokens.length - 1 || token === expected[at]);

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
  /** A whole saying of it waits on its audio to be judged. */
  judging: boolean;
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
  /** A transcript fragment with no timeline: the voice is talking, though it cannot be placed. */
  untimedText(text: string, nowMs: number): void;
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
 * whole result, alone between two pauses, and then only the stretches of audio shown to hold
 * those words and no others. Anything less plays nothing. Its price: a result plays once it was
 * all said.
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

  /** What words `from` to `to` say together, as results are compared: "twenty three" is 23. */
  const tokensOf = (from: number, to: number) =>
    matchWords(
      words
        .slice(from - base, to - base + 1)
        .map((said) => said.raw)
        .join(" "),
    );

  /**
   * The utterance each stretch begins with: one whose first word was transcribed as it started,
   * after the utterance of the stretch before. Of several, the first, once it came too late to be
   * in the stretch before; null when none could be, or when that one could be in it.
   */
  const pairAll = () => {
    let after = base - 1;
    let previous: Stretch | undefined;
    return stretches.map((stretch) => {
      const candidates: Array<number> = [];
      for (let index = after + 1; index < end(); index += 1) {
        const candidate = word(index);
        if (candidate === undefined || !startsUtterance(index)) continue;
        const lead = stretch.firstAt - candidate.firstAt;
        if (lead <= WORD_AHEAD_MS && lead >= -WORD_BEHIND_MS) candidates.push(index);
      }
      const first = candidates[0];
      // The timeline breaks between words, so two can come as a stretch starts; any after the
      // first are in it once the first's audio started after the stretch before had ended.
      const firstAt = first === undefined ? undefined : word(first)?.firstAt;
      const clear =
        firstAt !== undefined &&
        (previous === undefined || firstAt - WORD_BEHIND_MS > previous.lastLoudAt);
      previous = stretch;
      // Whichever it is, the next stretch begins later than the first of them.
      after = first ?? after;
      return {
        stretch,
        utterance: first !== undefined && (candidates.length === 1 || clear) ? first : null,
      };
    });
  };

  /** How many complete words from `from` say exactly the result; 0 when they do not. */
  const resultFrom = (from: number, expected: ReadonlyArray<string>): number => {
    for (let to = from; to < end(); to += 1) {
      if (word(to)?.closed !== true) return 0;
      const tokens = tokensOf(from, to);
      if (
        tokens.length === expected.length &&
        tokens.every((token, at) => token === expected[at])
      ) {
        return to - from + 1;
      }
      if (!leadsInto(tokens, expected)) return 0;
    }
    return 0;
  };

  /** Whether the words from `from` on say the start of the result, the newest perhaps in part. */
  const prefixFrom = (from: number, expected: ReadonlyArray<string>): boolean => {
    for (let to = from; to < end(); to += 1) {
      const tokens = tokensOf(from, to);
      if (!leadsInto(tokens, expected)) return false;
      if (to < end() - 1) continue;
      const last = tokens.at(-1);
      const wanted = expected[tokens.length - 1];
      if (last === undefined || wanted === undefined) return false;
      // A word under way, or a number said in words that may go on ("twenty" of 23).
      return (
        last === wanted ||
        (word(to)?.closed !== true && wanted.startsWith(last)) ||
        (/^-?\d/.test(last) && /^-?\d/.test(wanted))
      );
    }
    return false;
  };

  /**
   * The audio of words `from` to `to`, which say the result: the stretches from one `from` starts,
   * each starting one of its utterances in order and as long as its words, that no other word can
   * be in. The word before began before them; the next stretch began too late to hold `to`; the
   * word after came too late to be in them. Null while that cannot be told yet.
   */
  const audioFor = (
    from: number,
    to: number,
    current: Match,
    nowMs: number,
  ): { readonly startPos: number; readonly endPos: number } | string | null => {
    const last = word(to);
    // Every stretch that may hold its last word has begun.
    if (last === undefined || nowMs - last.firstAt < WORD_AHEAD_MS) return null;
    const paired = pairAll();
    const firstIndex = paired.findIndex(({ utterance }) => utterance === from);
    const lastIndex = paired.findLastIndex(
      ({ utterance }) => utterance !== null && utterance >= from && utterance <= to,
    );
    const opening = paired[firstIndex];
    const closing = paired[lastIndex];
    if (opening === undefined || closing === undefined) return "no stretch of audio starts with it";
    if (opening.stretch.startPos < current.fromPos) return "it started before the result went in";
    // The word before began at most WORD_AHEAD_MS after its transcript, so before this audio did.
    const before = from === 0 ? null : word(from - 1);
    if (
      before === undefined ||
      (before !== null && before.firstAt + WORD_AHEAD_MS >= opening.stretch.firstAt)
    ) {
      return "the word before it may be in its audio";
    }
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
      const extra = entry.stretch.endPos - entry.stretch.startPos - (ends.end - opens.start);
      if (extra > SPAN_LONG_MS) return `its audio runs ${Math.round(extra)} ms past its words`;
      // A stretch still under way may yet grow to its words.
      if (extra < -SPAN_SHORT_MS && entry.stretch.closed) {
        return `its audio is ${Math.round(-extra)} ms shorter than its words`;
      }
    }
    const closed = closing.stretch;
    // Once closed this long, every word in it was transcribed.
    if (!closed.closed || nowMs - closed.lastLoudAt < WORD_BEHIND_MS) return null;
    const next = paired[lastIndex + 1]?.stretch;
    if (next !== undefined && next.firstAt <= last.firstAt + WORD_AHEAD_MS) {
      return "its last word may be in the audio after it";
    }
    const after = word(to + 1);
    if (after !== undefined && after.firstAt <= closed.lastLoudAt + WORD_BEHIND_MS) {
      return "the word after it may be in its audio";
    }
    const startPos = opening.stretch.startPos;
    if ((chunks[0]?.pos ?? Number.POSITIVE_INFINITY) > startPos) return "its audio is gone";
    return { startPos, endPos: closed.endPos };
  };

  /** Plays the result once a window of words says it and its audio checks out. */
  const settle = (nowMs: number): RelayStep => {
    const current = match;
    if (current === null || current.played) return NOTHING;
    current.judging = false;
    for (let from = base; from < end(); from += 1) {
      const heard = word(from);
      if (
        heard === undefined ||
        heard.firstAt < current.startedAt ||
        heard.norms.length === 0 ||
        !startsUtterance(from)
      ) {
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
      if (found === null) {
        current.judging = true;
        continue;
      }
      if (typeof found === "string") {
        current.rejected.add(key);
        current.whys.push(found);
        continue;
      }
      const play = chunks
        .filter((chunk) => chunk.pos >= found.startPos && chunk.pos < found.endPos)
        .map(({ pcm, durationMs, level }) => ({ pcm, durationMs, level }));
      current.played = true;
      current.judging = false;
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
      if (current.judging) return true;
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
      // When each stretch of audio and each utterance came, from the result going in, and which
      // utterance each stretch paired with: what a refusal in a live run is judged on.
      const from = (current?.startedAt ?? 0) - 2_000;
      const at = (ms: number) => `${((ms - from - 2_000) / 1_000).toFixed(2)} s`;
      const timing = {
        stretches: pairAll()
          .filter(({ stretch }) => stretch.lastLoudAt >= from)
          .map(
            ({ stretch, utterance }) =>
              `${at(stretch.firstAt)} ${stretch.endPos - stretch.startPos} ms ${utterance === null ? "-" : (word(utterance)?.raw ?? "?")}`,
          )
          .join(", "),
        starts: words
          .flatMap((said, index) =>
            said.firstAt >= from && startsUtterance(base + index)
              ? [`${said.raw} ${at(said.firstAt)}`]
              : [],
          )
          .join(", "),
      };
      return {
        ...(current === null ? {} : timing),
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
              judging: false,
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
      // Audio back after a gap: what follows is a stretch of its own, ticked or not.
      if (nowMs - lastChunkAt >= AUDIO_GONE_MS) closeStretch();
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
    untimedText(text, nowMs) {
      if (text.trim() !== "") wordAt = nowMs;
    },
    text(fragment, nowMs) {
      if (fragment.text.trim() !== "") wordAt = nowMs;
      const continues = !/^\s/.test(fragment.text);
      for (const [index, raw] of fragment.text.split(/\s+/).entries()) {
        if (raw === "") continue;
        const newest = word(end() - 1);
        const norms = matchWords(raw);
        // The rest of a word that came in pieces, or punctuation that ends it ("fix" then ".");
        // other punctuation, such as a sign, starts a word of its own.
        if (
          newest !== undefined &&
          !newest.closed &&
          ((index === 0 && continues) || (norms.length === 0 && /^[.,!?;:]+$/.test(raw)))
        ) {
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
