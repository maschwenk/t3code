import { OUTPUT_SILENCE_LEVEL } from "./voiceProtocol.ts";

/** Silence in the audio that ends a stretch of the voice's speech; shorter gaps fall between words. */
const STRETCH_PAUSE_MS = 300;
/**
 * No audio at all for this long: the stream stalled or stopped. It only stops a saying from counting
 * as under way; a stall is never a pause, since the audio after it may go on with the same word.
 */
const AUDIO_GONE_MS = 1_000;
/** A gap this long between two words on the transcript's timeline (200 ms steps) is a pause. */
const TIMELINE_PAUSE_MS = 200;
/**
 * A word's audio began up to 612 ms after its transcript in testing, where the audio kept pace with
 * the clock; by the audio itself, 100 to 500 ms for the words that began a stretch in the probes...
 */
const WORD_AHEAD_MS = 700;
/** ...and is taken to begin at most this much audio before it. */
const WORD_BEHIND_MS = 300;
/**
 * A stretch's audio ran 0 to 500 ms longer than its words' span on the timeline in testing, which
 * steps 200 ms. Off by more, the audio holds a word the transcript does not, or lacks one.
 */
const SPAN_SHORT_MS = 200;
const SPAN_LONG_MS = 700;
/** A word can come in pieces ("Snooz", "ing"); once this much audio came with no new piece, it is complete. */
const WORD_OPEN_MS = 300;
/** The voice stops counting as saying the result when no word of it came this long. */
const SAYING_STALE_MS = 1_500;
const MAX_WORDS = 400;
const MAX_STRETCHES = 100;
/** The voice's audio kept while one result is checked. */
const MAX_BUFFER_MS = 30_000;
/** A sign or "#" the transcript sends apart from the number it belongs to ("- 5", "# 192"). */
const NUMBER_MARK = /^[-−#]$/;
/** Punctuation the transcript sends on its own, such as a late ".": it has no sound. */
const SOUNDLESS = /^[.,!?;:…"'“”‘’()—–]+$/;
/** Whether a transcript fragment holds anything the voice says aloud. */
const voiced = (text: string) => text.trim() !== "" && !SOUNDLESS.test(text.trim());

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

/**
 * Number words as digits: "twenty-three" is 23, "one thousand two hundred" is 1200, and "two
 * forty-five" is 2 45.
 */
function numbersAsDigits(tokens: ReadonlyArray<string>): Array<string> {
  const out: Array<string> = [];
  let thousands = 0;
  let group: number | null = null;
  let last: "unit" | "tens" | "hundred" | "thousand" | null = null;
  const flush = () => {
    if (group !== null) out.push(String(thousands + group));
    thousands = 0;
    group = null;
    last = null;
  };
  for (const token of tokens) {
    const unit = UNITS[token];
    const tens = TENS[token];
    const scaled = last === "hundred" || last === "thousand";
    if (tens !== undefined) {
      if (group !== null && scaled) group += tens;
      else {
        flush();
        group = tens;
      }
      last = "tens";
    } else if (unit !== undefined) {
      if (group !== null && ((last === "tens" && unit < 10) || scaled)) group += unit;
      else {
        flush();
        group = unit;
      }
      last = "unit";
    } else if (token === "hundred" && group !== null && (last === "unit" || last === "tens")) {
      group *= 100;
      last = "hundred";
    } else if (token === "thousand" && group !== null && thousands === 0 && last !== "thousand") {
      thousands = group * 1_000;
      group = 0;
      last = "thousand";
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
 * one apart from its number ("- 5" is -5), but not a hyphen in a name ("PR-192" is pr 192).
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
  const tokens =
    spelled.match(/(?<![a-z0-9])-\d+(?:\.\d+)?|\d+(?:\.\d+)?|[a-z]+(?:'[a-z]+)*/g) ?? [];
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
  /** Where in the audio its first and its last piece came: how much audio had come by then. */
  readonly firstPos: number;
  atPos: number;
  /**
   * The earliest its sound may begin: its transcript comes before any chunk that starts more than
   * WORD_BEHIND_MS into it, so at most that much before the chunk that came just ahead of it.
   */
  readonly soundFrom: number;
  /** When its last piece came, for liveness only; never to place or order it. */
  at: number;
  /** No more pieces can join it. */
  closed: boolean;
}

/** Speech between two pauses in the voice's audio, which carries no timestamps. */
interface Stretch {
  readonly startPos: number;
  /** Where its last loud chunk ends. */
  loudEnd: number;
  closed: boolean;
}

interface Buffered extends RelayChunk {
  readonly pos: number;
}

interface Match {
  readonly expected: ReadonlyArray<string>;
  /** Speech and words that started before the result went in, such as a guess, are never it. */
  readonly fromPos: number;
  readonly fromWord: number;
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
  /**
   * How much of the voice's audio has been quiet; a word counts as speech from its transcript on.
   * A stall adds nothing: the voice may go on where it left off.
   */
  quietFor(): number;
  /** What the voice said since the result went in, what played, and why it did not. */
  heard(): Readonly<Record<string, string | number | boolean | null>>;
  /** Plays only `result`, once the voice said all of it; false for a result without words. */
  start(result: string): boolean;
  stop(): void;
  /** A new connection: its audio and timeline start again. */
  reset(): void;
  /** One chunk of the voice's audio; null when no result is being checked. */
  audio(chunk: RelayChunk, nowMs: number): RelayStep | null;
  /** A transcript fragment with no timeline: the voice is talking, though it cannot be placed. */
  untimedText(text: string): void;
  /** One transcript fragment and its span on the timeline; null when no result is being checked. */
  text(
    fragment: { readonly text: string; readonly start: number; readonly end: number },
    nowMs: number,
  ): RelayStep | null;
  /** Plays the result once it may. */
  tick(): RelayStep;
}

const NOTHING: RelayStep = { play: [], shown: "" };

/**
 * D17: while Claude's result is read, the voice's speech reaches the user only once it said the
 * whole result, alone between two pauses, and then only the stretches of audio shown to hold
 * those words and no others. Anything less plays nothing. Its price: a result plays once it was
 * all said.
 */
export function makeResultRelay(): ResultRelay {
  // Every place is how much of the voice's audio came before it, by its samples. One socket keeps a
  // word's transcript ahead of its audio however the network bunches or stalls the stream; arrival
  // times keep neither, so they never place a word or end a stretch.
  let pos = 0;
  /** Where the newest chunk starts. */
  let lastChunkStart = Number.NEGATIVE_INFINITY;
  let quietMs = Number.POSITIVE_INFINITY;
  let lastChunkAt = Number.NEGATIVE_INFINITY;
  let wordPos = Number.NEGATIVE_INFINITY;
  let words: Array<Word> = [];
  let base = 0;
  let stretches: Array<Stretch> = [];
  let chunks: Array<Buffered> = [];
  let bufferedMs = 0;
  let match: Match | null = null;

  const end = () => base + words.length;
  const word = (index: number): Word | undefined => words[index - base];

  /** The nearest word with a sound before `index`: null when none ever came, undefined when gone. */
  const voicedBefore = (index: number): Word | null | undefined => {
    for (let at = index - 1; at >= 0; at -= 1) {
      const said = word(at);
      if (said === undefined || !SOUNDLESS.test(said.raw)) return said;
    }
    return null;
  };

  /** Whether word `index` starts an utterance: the first word, or one after a pause. */
  const startsUtterance = (index: number): boolean => {
    const current = word(index);
    if (current === undefined) return false;
    const before = voicedBefore(index);
    return before == null || current.start - before.end >= TIMELINE_PAUSE_MS;
  };

  /** The first word with a sound after `index`, once one came. */
  const voicedAfter = (index: number): number | undefined => {
    for (let at = index + 1; at < end(); at += 1) {
      if (!SOUNDLESS.test(word(at)?.raw ?? "")) return at;
    }
    return undefined;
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
        if (candidate === undefined || SOUNDLESS.test(candidate.raw) || !startsUtterance(index)) {
          continue;
        }
        const lead = stretch.startPos - candidate.firstPos;
        if (lead <= WORD_AHEAD_MS && lead >= -WORD_BEHIND_MS) candidates.push(index);
      }
      const first = candidates[0];
      // The timeline breaks between words, so two can come as a stretch starts; any after the
      // first are in it once the first's audio started after the stretch before had ended.
      const soundFrom = first === undefined ? undefined : word(first)?.soundFrom;
      const clear =
        soundFrom !== undefined && (previous === undefined || soundFrom > previous.loudEnd);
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
  ): { readonly startPos: number; readonly endPos: number } | string | null => {
    const last = word(to);
    // Every stretch that may hold its last word has begun. At each bound below, it is refused.
    if (last === undefined || pos - last.atPos <= WORD_AHEAD_MS) return null;
    const paired = pairAll();
    const firstIndex = paired.findIndex(({ utterance }) => utterance === from);
    const lastIndex = paired.findLastIndex(
      ({ utterance }) => utterance !== null && utterance >= from && utterance <= to,
    );
    const opening = paired[firstIndex];
    const closing = paired[lastIndex];
    if (opening === undefined || closing === undefined) return "no stretch of audio starts with it";
    if (opening.stretch.startPos < current.fromPos) return "it started before the result went in";
    // The word before, even its last piece, began at most WORD_AHEAD_MS after it came, so before
    // this audio did.
    const before = voicedBefore(from);
    if (
      before === undefined ||
      (before !== null && before.atPos + WORD_AHEAD_MS >= opening.stretch.startPos)
    ) {
      return "the word before it may be in its audio";
    }
    // Its first word began after the stretch before ended: else that stretch may hold it, and this
    // one only a sound with no words, such as a breath, that would play in its place.
    const earlier = paired[firstIndex - 1]?.stretch;
    const first = word(from);
    if (first === undefined || (earlier !== undefined && first.soundFrom <= earlier.loudEnd)) {
      return "its first word may be in the audio before it";
    }
    let previous = from - 1;
    for (let index = firstIndex; index <= lastIndex; index += 1) {
      const entry = paired[index];
      if (entry === undefined || entry.utterance === null || entry.utterance <= previous) {
        return "a stretch inside it is not one of its utterances";
      }
      previous = entry.utterance;
      const following = paired[index + 1]?.utterance ?? null;
      let lastWord = index === lastIndex || following === null ? to : following - 1;
      // Punctuation sent on its own has no sound, so it ends no stretch's words.
      while (lastWord > entry.utterance && SOUNDLESS.test(word(lastWord)?.raw ?? "")) lastWord -= 1;
      const opens = word(entry.utterance);
      const ends = word(lastWord);
      if (opens === undefined || ends === undefined) return "its words are gone";
      const extra = entry.stretch.loudEnd - entry.stretch.startPos - (ends.end - opens.start);
      // Tolerances, which a timeline break of one step meets exactly; the checks on the words
      // before and after, not these, keep other words out of its audio.
      if (extra > SPAN_LONG_MS) return `its audio runs ${Math.round(extra)} ms past its words`;
      // A stretch still under way may yet grow to its words.
      if (extra < -SPAN_SHORT_MS && entry.stretch.closed) {
        return `its audio is ${Math.round(-extra)} ms shorter than its words`;
      }
    }
    const closed = closing.stretch;
    // Closed by silence in the audio itself; and a word's transcript comes before any chunk
    // that starts more than WORD_BEHIND_MS into its sound, so once one starts past that bound,
    // every word that may be in this audio has come.
    if (!closed.closed || lastChunkStart <= closed.loudEnd + WORD_BEHIND_MS) return null;
    const next = paired[lastIndex + 1]?.stretch;
    if (next !== undefined && next.startPos <= last.atPos + WORD_AHEAD_MS) {
      return "its last word may be in the audio after it";
    }
    const afterIndex = voicedAfter(to);
    const after = afterIndex === undefined ? undefined : word(afterIndex);
    if (after !== undefined && after.soundFrom <= closed.loudEnd) {
      return "the word after it may be in its audio";
    }
    const startPos = opening.stretch.startPos;
    if ((chunks[0]?.pos ?? Number.POSITIVE_INFINITY) > startPos) return "its audio is gone";
    return { startPos, endPos: closed.loudEnd };
  };

  /** Plays the result once a window of words says it and its audio checks out. */
  const settle = (): RelayStep => {
    const current = match;
    if (current === null || current.played) return NOTHING;
    current.judging = false;
    for (let from = base; from < end(); from += 1) {
      const heard = word(from);
      if (
        heard === undefined ||
        from < current.fromWord ||
        (heard.norms.length === 0 && !NUMBER_MARK.test(heard.raw)) ||
        !startsUtterance(from)
      ) {
        continue;
      }
      const length = resultFrom(from, current.expected);
      if (length === 0) continue;
      const to = from + length - 1;
      const key = `${from}:${to}`;
      if (current.rejected.has(key)) continue;
      const next = voicedAfter(to);
      const found =
        next !== undefined && !startsUtterance(next)
          ? "the voice ran on into more words"
          : audioFor(from, to, current);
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

  /** Completes the newest word once enough audio came with no more pieces of it. */
  const closeNewest = () => {
    const newest = word(end() - 1);
    if (newest !== undefined && !newest.closed && pos - newest.atPos >= WORD_OPEN_MS) {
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
      // Its audio is judged as soon as it pauses; stalled, the judgment waits on nothing.
      if (current.judging && nowMs - lastChunkAt < AUDIO_GONE_MS) return true;
      const newest = word(end() - 1);
      if (newest === undefined || nowMs - newest.at > SAYING_STALE_MS) return false;
      for (let from = end() - 1; from >= base; from -= 1) {
        const heard = word(from);
        if (heard === undefined || from < current.fromWord) return false;
        if (startsUtterance(from) && prefixFrom(from, current.expected)) return true;
      }
      return false;
    },
    said() {
      return match !== null && match.played;
    },
    quietFor() {
      return Math.min(quietMs, pos - wordPos - WORD_AHEAD_MS);
    },
    heard() {
      const current = match;
      const since =
        current === null ? [] : words.filter((_said, index) => base + index >= current.fromWord);
      const span = current?.span ?? null;
      // Where each stretch of audio and each utterance came, in the audio from where the result
      // went in, and which utterance each stretch paired with: what a refusal in a live run is
      // judged on.
      const from = current?.fromPos ?? 0;
      const at = (place: number) => `${((place - from) / 1_000).toFixed(2)} s`;
      const timing = {
        stretches: pairAll()
          .filter(({ stretch }) => stretch.loudEnd >= from - 2_000)
          .map(
            ({ stretch, utterance }) =>
              `${at(stretch.startPos)} ${stretch.loudEnd - stretch.startPos} ms ${utterance === null ? "-" : (word(utterance)?.raw ?? "?")}`,
          )
          .join(", "),
        starts: words
          .flatMap((said, index) =>
            said.firstPos >= from - 2_000 &&
            !SOUNDLESS.test(said.raw) &&
            startsUtterance(base + index)
              ? [`${said.raw} ${at(said.firstPos)}`]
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
        quietMs: Number.isFinite(quietMs) ? quietMs : null,
      };
    },
    start(result) {
      const expected = matchWords(result);
      chunks = [];
      bufferedMs = 0;
      match =
        expected.length === 0
          ? null
          : {
              expected,
              fromPos: pos,
              fromWord: end(),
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
      lastChunkStart = Number.NEGATIVE_INFINITY;
      quietMs = Number.POSITIVE_INFINITY;
      lastChunkAt = Number.NEGATIVE_INFINITY;
      wordPos = Number.NEGATIVE_INFINITY;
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
      lastChunkStart = at;
      lastChunkAt = nowMs;
      if (chunk.level >= OUTPUT_SILENCE_LEVEL) {
        const open = stretches.at(-1);
        if (open === undefined || open.closed) {
          stretches.push({ startPos: at, loudEnd: pos, closed: false });
          if (stretches.length > MAX_STRETCHES) stretches.shift();
        } else {
          open.loudEnd = pos;
        }
        quietMs = 0;
      } else {
        quietMs += chunk.durationMs;
        const open = stretches.at(-1);
        if (open !== undefined && quietMs >= STRETCH_PAUSE_MS) open.closed = true;
      }
      closeNewest();
      if (match === null) return null;
      if (!match.played) {
        chunks.push({ pcm: chunk.pcm, durationMs: chunk.durationMs, level: chunk.level, pos: at });
        bufferedMs += chunk.durationMs;
        while (bufferedMs > MAX_BUFFER_MS) bufferedMs -= chunks.shift()?.durationMs ?? bufferedMs;
      }
      return settle();
    },
    untimedText(text) {
      if (voiced(text)) wordPos = pos;
    },
    text(fragment, nowMs) {
      if (voiced(fragment.text)) wordPos = pos;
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
          newest.atPos = pos;
          newest.at = nowMs;
        } else {
          if (newest !== undefined) newest.closed = true;
          words.push({
            raw,
            norms,
            start: fragment.start,
            end: fragment.end,
            firstPos: pos,
            atPos: pos,
            soundFrom: lastChunkStart - WORD_BEHIND_MS,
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
      return match === null ? null : settle();
    },
    tick() {
      return settle();
    },
  };
}
