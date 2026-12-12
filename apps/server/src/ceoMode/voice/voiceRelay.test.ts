import { assert, describe, it } from "@effect/vitest";

import { makeResultRelay, type RelayStep } from "./voiceRelay.ts";

const MERGE = "Sending option one: merge the fix.";

/**
 * What the voice says: words, a pause in ms, `{ timeline }` moving the transcript's timeline on
 * with no pause in the audio, as the endpoint does inside speech, or `{ stall }` ms in which nothing
 * arrives, `after` frames of audio into what follows.
 */
type Part =
  | string
  | number
  | { readonly timeline: number }
  | { readonly stall: number; readonly after?: number };

interface Delivery {
  /** How much audio ahead of its word's sound each transcript piece is sent; negative to lag. */
  readonly leadMs?: number;
  /** The 100 ms frames in each chunk, in turn: [3] sends 300 ms chunks, [2, 3, 1] varies them. */
  readonly chunkFrames?: ReadonlyArray<number>;
  /** How many times faster than real time the endpoint makes and sends its audio. */
  readonly speed?: number;
}

/** Chunks of 300 ms, chunks of sizes that vary, audio three times faster than real time, and both. */
const BUNCHED: ReadonlyArray<Delivery> = [
  { chunkFrames: [3] },
  { chunkFrames: [2, 3, 1] },
  { speed: 3 },
  { chunkFrames: [3, 2], speed: 4 },
];

/**
 * The voice saying `script` while `result` is checked: words of 200 to 400 ms, "~" 100 ms of noise,
 * transcript pieces sent as written and chunks once made, in that order, ticks every 200 ms. What
 * played, word by word ("fix.[2/3]" for a word only partly played), what was shown, and why not.
 */
const relayed = (result: string, script: ReadonlyArray<Part>, delivery: Delivery = {}) => {
  const relay = makeResultRelay();
  relay.start(result);
  const names: Array<{ readonly word: string; readonly frames: number }> = [];
  const frames: Array<number | null> = [];
  const stalls = new Map<number, number>();
  const pieces: Array<{ frame: number; text: string; start: number; end: number }> = [];
  let shift = 0;
  for (const part of script) {
    if (typeof part === "number") {
      for (let ms = 0; ms < part; ms += 100) frames.push(null);
      continue;
    }
    if (typeof part !== "string") {
      if ("stall" in part) {
        const at = frames.length + (part.after ?? 0);
        stalls.set(at, (stalls.get(at) ?? 0) + part.stall);
      } else {
        shift += part.timeline;
      }
      continue;
    }
    for (const word of part.split(" ")) {
      const parts = word.split("|");
      const whole = parts.join("");
      // Punctuation the transcript sends on its own has no sound.
      const chunks = /^[.,!?;:]+$/.test(whole)
        ? 0
        : whole === "~"
          ? 1
          : whole.length <= 3
            ? 2
            : whole.length <= 6
              ? 3
              : 4;
      const id = names.push({ word: whole, frames: chunks }) - 1;
      const first = frames.length;
      for (let chunk = 0; chunk < chunks; chunk += 1) frames.push(id);
      if (whole === "~") continue;
      const start = shift + Math.floor(first / 2) * 200;
      const end = shift + Math.ceil((first + chunks) / 2) * 200;
      for (const [index, text] of parts.entries()) {
        pieces.push({ frame: first + index, text: index === 0 ? ` ${text}` : text, start, end });
      }
    }
  }
  const played: Array<number> = [];
  let shown = "";
  const take = (step: RelayStep | null) => {
    for (const chunk of step?.play ?? []) {
      for (const id of chunk.pcm.split(",")) if (id !== "") played.push(Number(id));
    }
    shown += step?.shown ?? "";
  };
  let clock = 1_000;
  let nextTick = clock;
  const tickUntil = (nowMs: number) => {
    for (; nextTick <= nowMs; nextTick += 200) take(relay.tick());
  };
  const lead = Math.round((delivery.leadMs ?? 300) / 100);
  const pattern = delivery.chunkFrames ?? [1];
  const frameMs = 100 / (delivery.speed ?? 1);
  let chunk: Array<number | null> = [];
  let sent = 0;
  for (let made = -Math.max(lead, 0); made < frames.length + Math.max(-lead, 0); made += 1) {
    clock += stalls.get(made) ?? 0;
    tickUntil(clock);
    for (const piece of pieces) {
      if (piece.frame - lead === made) take(relay.text(piece, clock));
    }
    clock += frameMs;
    const frame = frames[made];
    if (frame === undefined) continue;
    chunk.push(frame);
    if (chunk.length < (pattern[sent % pattern.length] ?? 1) && made < frames.length - 1) continue;
    tickUntil(clock);
    const pcm = chunk.map((id) => (id === null ? "" : String(id))).join(",");
    const level = chunk.some((id) => id !== null) ? 3_000 : 0;
    take(relay.audio({ pcm, durationMs: chunk.length * 100, level }, clock));
    chunk = [];
    sent += 1;
  }
  tickUntil(clock + 2_000);
  const counts = new Map<number, number>();
  for (const id of played) counts.set(id, (counts.get(id) ?? 0) + 1);
  return {
    words: played
      .filter((id, index) => played[index - 1] !== id)
      .map((id) => {
        const name = names[id];
        const count = counts.get(id) ?? 0;
        if (name === undefined) return "?";
        return count === name.frames ? name.word : `${name.word}[${count}/${name.frames}]`;
      })
      .join(" "),
    shown: shown.trim(),
    whys: String(relay.heard().notPlayed),
  };
};

describe("result relay", () => {
  it("plays exactly the result's audio when the voice says it between pauses, however the audio comes", () => {
    // A word's transcript may come a whole chunk late, so with 300 ms chunks only a longer pause
    // shows that the result's first word is not in the audio before it.
    for (const delivery of [{}, ...BUNCHED]) {
      const { words, shown, whys } = relayed(MERGE, ["Merged.", 1_500, MERGE, 1_000], delivery);
      assert.strictEqual(words, MERGE, `${JSON.stringify(delivery)}: ${whys}`);
      assert.strictEqual(shown, MERGE);
    }
  });

  it("plays a result whose first words both came as its audio started, the timeline breaking between them", () => {
    // As live: "Sending" and "option" could each start the audio by when they came; the first
    // does, since it came well after the audio before had ended.
    const { words, whys } = relayed(MERGE, [
      "Merged.",
      800,
      "Sending",
      { timeline: 200 },
      "option one: merge the fix.",
      1_000,
    ]);
    assert.strictEqual(words, MERGE, whys);
  });

  it("plays nothing when a word of the voice's own may open the result's audio", () => {
    // The timeline shows no pause after "Okay.", where the audio has one, and a break inside
    // the speech after "Merged.", so the result's first word looks like where the audio starts.
    const { words, whys } = relayed(MERGE, [
      "Okay.",
      300,
      { timeline: -200 },
      "Merged.",
      { timeline: 200 },
      MERGE,
      1_000,
    ]);
    assert.strictEqual(words, "");
    assert.include(whys, "the word before it may be in its audio");
  });

  it("plays nothing when the stream stalls between a word's transcript and its audio, right before the result", () => {
    // "Merged." is transcribed, then nothing arrives for a while; its audio runs into the result's.
    const before = relayed(MERGE, [
      "Okay.",
      300,
      { stall: 1_100 },
      "Merged.",
      { timeline: 200 },
      MERGE,
      1_000,
    ]);
    assert.strictEqual(before.words, "");
    assert.include(before.whys, "no stretch of audio starts with it");
    // The stall comes inside a word of its own, and the rest of that word runs into the result.
    const inside = relayed(
      MERGE,
      [{ stall: 1_000, after: 1 }, "Not", { timeline: 200 }, MERGE, 1_000],
      { leadMs: 100 },
    );
    assert.strictEqual(inside.words, "");
  });

  it("plays nothing when a word of its own came glued onto the word before the result, and opens the result's audio", () => {
    // "Okay" and "Merged" came with no space between, one word to the transcript, but "Merged"
    // is said after a pause, right before the result, 600 ms of audio after it came.
    const relay = makeResultRelay();
    relay.start(MERGE);
    const sounds = new Map<number, string>();
    const texts: Array<{ at: number; text: string; start: number; end: number }> = [];
    /** `text` comes at audio `at`, spans `start` on the timeline, and sounds `frames` from `from`. */
    const say = (text: string, at: number, start: number, from: number, frames: number) => {
      texts.push({ at, text, start, end: start + frames * 100 });
      for (let frame = 0; frame < frames; frame += 1) sounds.set(from + frame * 100, text.trim());
    };
    say(" Okay", 0, 0, 0, 2);
    say("Merged", 200, 200, 800, 3);
    let from = 1_100;
    for (const [index, text] of MERGE.split(" ").entries()) {
      const frames = [4, 3, 3, 3, 2, 3][index] ?? 3;
      say(` ${text}`, from - 300, from, from, frames);
      from += frames * 100;
    }
    const played: Array<string> = [];
    for (let place = 0; place < from + 1_000; place += 100) {
      const steps = texts.flatMap((text) =>
        text.at === place ? [relay.text(text, 1_000 + place)] : [],
      );
      const sound = sounds.get(place);
      steps.push(
        relay.audio(
          { pcm: sound ?? "", durationMs: 100, level: sound === undefined ? 0 : 3_000 },
          1_100 + place,
        ),
      );
      if (place % 200 === 0) steps.push(relay.tick());
      for (const step of steps) for (const chunk of step?.play ?? []) played.push(chunk.pcm);
    }
    assert.deepStrictEqual(played, []);
    assert.include(String(relay.heard().notPlayed), "the word before it may be in its audio");
  });

  it("plays nothing when a word of the voice's own may close the result's audio, however the audio comes", () => {
    // A click after the pause could stand for "Done.", which is in the result's audio.
    const clicked = relayed(MERGE, [MERGE, { timeline: 200 }, "Done.", 300, "~", 1_000], {
      leadMs: 0,
    });
    assert.strictEqual(clicked.words, "");
    assert.include(clicked.whys, "the word after it may be in its audio");
    for (const delivery of [{}, ...BUNCHED]) {
      for (const leadMs of [300, -200]) {
        const ranOn = relayed(MERGE, [MERGE, { timeline: 200 }, "No.", 1_000], {
          ...delivery,
          leadMs,
        });
        assert.strictEqual(ranOn.words, "", JSON.stringify({ ...delivery, leadMs }));
      }
    }
  });

  it("plays a result whose closing punctuation the transcript sends late and on its own, which has no sound", () => {
    const { words, whys } = relayed(MERGE, ["Sending option one: merge the fix", 400, ".", 1_000]);
    assert.strictEqual(words, "Sending option one: merge the fix", whys);
  });

  it("plays nothing when the voice runs on after a stall with no pause in its audio, and the result after a real one", () => {
    assert.strictEqual(relayed(MERGE, [MERGE, { stall: 1_000 }, "Merged!", 1_000]).words, "");
    assert.strictEqual(
      relayed(MERGE, [MERGE, 800, { stall: 1_000 }, "Merged!", 1_000]).words,
      MERGE,
    );
  });

  it("plays nothing when the result's last word may be in audio after the stretch it seems to end", () => {
    // Noise pairs with "No.", whose own audio comes after it, so the result would end early.
    const { words, whys } = relayed("Option one? No.", [
      "Option one?",
      300,
      "~",
      400,
      "No.",
      1_000,
    ]);
    assert.strictEqual(words, "");
    assert.include(whys, "its last word may be in the audio after it");
    // A one-word result is never stood in for by a click before it.
    assert.strictEqual(relayed("OK.", ["~", 300, "OK.", 1_000]).words, "");
  });

  it("plays nothing when the result's first word may be in the audio before the stretch it seems to open", () => {
    // "OK." is said right after "Merged.", its transcript late; a click after the pause could
    // stand in for it.
    const { words, whys } = relayed("OK.", ["Merged.", { timeline: 200 }, "OK.", 600, "~", 1_000], {
      leadMs: -200,
    });
    assert.strictEqual(words, "");
    assert.include(whys, "its first word may be in the audio before it");
  });

  it("matches ids with hyphens, a sign or # apart from a leading number, and numbers in words", () => {
    const said = (result: string, spoken: string) => relayed(result, [spoken, 1_000]).words;
    const ids = "Merging PR-192 with GPT-5 and step-1.";
    assert.strictEqual(
      said(ids, "Merging PR 192 with GPT 5 and step 1."),
      "Merging PR 192 with GPT 5 and step 1.",
    );
    assert.strictEqual(said(ids, ids), ids);
    assert.strictEqual(said("#192 is merged.", "# 192 is merged."), "# 192 is merged.");
    assert.strictEqual(said("-5 is the balance.", "- 5 is the balance."), "- 5 is the balance.");
    assert.strictEqual(said("The balance is -5.", "The balance is -|5."), "The balance is -5.");
    assert.strictEqual(said("The balance is -5.", "The balance is 5."), "");
    assert.strictEqual(
      said("Snoozed 1200 tasks.", "Snoozed one thousand two hundred tasks."),
      "Snoozed one thousand two hundred tasks.",
    );
  });

  it("counts a whole saying as under way while its audio is judged, until the stream stalls a second", () => {
    const relay = makeResultRelay();
    relay.start(MERGE);
    const spoken = MERGE.split(" ");
    for (const [index, text] of spoken.entries()) {
      relay.text({ text: ` ${text}`, start: index * 300, end: index * 300 + 300 }, index * 300);
    }
    for (let at = 300; at <= 2_100; at += 100) {
      relay.audio({ pcm: "a", durationMs: 100, level: 3_000 }, at);
    }
    // The stream stalls before the pause that would end its audio, long after its last word came.
    assert.isTrue(relay.saying(3_050));
    assert.isEmpty(relay.tick().play);
    // A stall is no pause: it waits on nothing, and only silence in the audio lets it play.
    assert.isFalse(relay.saying(3_150));
    assert.isFalse(relay.said());
    // Three silent chunks close its audio; it plays once a chunk starts past where a word after
    // it, its transcript as late as it may be, would have come.
    for (let at = 3_200; at <= 3_500; at += 100) {
      relay.audio({ pcm: "", durationMs: 100, level: 0 }, at);
    }
    assert.isFalse(relay.said());
    relay.audio({ pcm: "", durationMs: 100, level: 0 }, 3_600);
    assert.isTrue(relay.said());
  });
});

/** A seeded source of numbers in [0, 1), so a failing case runs again from its seed. */
const seededRandom = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const FUZZ_CASES = 4_000;
const FUZZ_RESULTS = [
  MERGE,
  "Not merged.",
  "Option one? No.",
  "OK.",
  "Settling this thread as is.",
  "Snoozing PR-192 until 8 a.m.",
] as const;
const FUZZ_WRONG = [
  "No!",
  "Okay,",
  "Merged.",
  "Not",
  "I",
  "think",
  "so.",
  "Done.",
  "Sending",
  "merge",
  "fix.",
  "one",
] as const;
/** How much audio ahead of its word's sound a transcript piece comes: 0.7 s ahead to 0.3 s behind. */
const FUZZ_LEADS = [700, 700, 600, 400, 300, 100, 0, -100, -200, -300, -300] as const;
const FUZZ_GAPS = [0, 0, 100, 200, 300, 300, 400, 600, 700, 800, 1_000] as const;
const FUZZ_CHUNKS: readonly [ReadonlyArray<number>, ...ReadonlyArray<ReadonlyArray<number>>] = [
  [1],
  [2],
  [3],
  [1, 2],
  [3, 1, 2],
  [2, 3, 1],
  [3, 3, 1],
];

const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9 ]/g, "");

interface FuzzSound {
  /** Empty for a click, which the transcript never has. */
  readonly text: string;
  readonly frames: number;
  /** Which whole saying of the result it is part of; null when it is no part of one. */
  readonly saying: number | null;
}

interface FuzzPiece {
  pos: number;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** Where its word's sound begins; NaN for punctuation sent apart, which has none. */
  readonly soundAt: number;
}

/**
 * One random case within the relay's bounds: each transcript piece, in order, comes at most 0.7 s of
 * audio ahead of its word's sound and before any chunk starting over 0.3 s into it. The result is
 * said whole, broken or not at all, among wrong words and clicks. Returns what went wrong.
 */
const fuzzCase = (seed: number) => {
  const random = seededRandom(seed);
  const pick = <T>(items: readonly [T, ...ReadonlyArray<T>]): T =>
    items[Math.floor(random() * items.length)] ?? items[0];
  const result = pick(FUZZ_RESULTS);
  const resultWords = result.split(" ");
  const sounds: Array<FuzzSound> = [];
  const frames: Array<number | null> = [];
  const pieces: Array<FuzzPiece> = [];
  const story: Array<string> = [];
  let shift = 0;
  let sayings = 0;
  let firstSayingPiece: number | null = null;

  const pause = (ms: number) => {
    for (let at = 0; at < ms; at += 100) frames.push(null);
    if (ms > 0) story.push(`${ms}`);
  };
  const say = (
    text: string,
    saying: number | null,
    tight?: { readonly count: number; readonly lead: number },
  ) => {
    if (random() < 0.3) shift += 200;
    const count = tight?.count ?? (text === "" ? 1 : 1 + Math.floor(random() * 4));
    const id = sounds.push({ text, frames: count, saying }) - 1;
    const first = frames.length;
    for (let frame = 0; frame < count; frame += 1) frames.push(id);
    if (text === "") {
      story.push("~");
      return;
    }
    const soundAt = first * 100;
    const start = shift + Math.floor(first / 2) * 200;
    const end = shift + Math.ceil((first + count) / 2) * 200;
    const alone = /[.,!?;:]$/.test(text) && random() < 0.3 ? text.slice(-1) : "";
    const body = alone === "" ? text : text.slice(0, -1);
    const cut =
      body.length > 2 && random() < 0.25 ? 1 + Math.floor(random() * (body.length - 1)) : 0;
    const parts = cut === 0 ? [body] : [body.slice(0, cut), body.slice(cut)];
    const lead = tight?.lead ?? pick(FUZZ_LEADS);
    for (const [index, part] of parts.entries()) {
      const pos = soundAt + Math.min(index, count - 1) * 100 - lead;
      pieces.push({ pos, text: index === 0 ? ` ${part}` : part, start, end, soundAt });
    }
    if (alone !== "") {
      const pos = (first + count) * 100 + pick([0, 100, 200, 300, 400]);
      pieces.push({ pos, text: alone, start, end, soundAt: Number.NaN });
    }
    story.push(`${parts.join("|")}${alone === "" ? "" : `+${alone}`}(${count})@${lead}`);
  };

  pause(pick([0, 200, 500]));
  let previous: string | null = null;
  const utterances = 1 + Math.floor(random() * 4);
  for (let index = 0; index < utterances; index += 1) {
    const kind = pick(["result", "result", "near", "wrong", "wrong", "click"]);
    let gap: number = pick(FUZZ_GAPS);
    // A click right by a saying may merge into its audio like a breath: only one apart is wrong.
    if (
      (kind === "click" && previous === "result") ||
      (kind === "result" && previous === "click")
    ) {
      gap = Math.max(gap, 800);
    }
    if (index > 0) pause(gap);
    story.push(kind === "result" ? "[" : kind === "near" ? "<" : "");
    if (kind === "result" || kind === "near") firstSayingPiece ??= pieces.length;
    if (kind === "result") {
      const saying = sayings++;
      for (const [at, word] of resultWords.entries()) {
        if (at > 0) {
          const inner = pick([0, 0, 0, 100, 200, 300, 400, 700]);
          // A click alone in a pause inside it, where a word's audio might be taken to be.
          if (inner >= 300 && random() < 0.3) {
            pause(pick([300, 400]));
            say("", null);
            pause(pick([300, 400, 500, 600]));
          } else {
            pause(inner);
          }
        }
        say(word, saying);
      }
      // A short wrong word right after it, its transcript as late as it may be.
      if (random() < 0.3) {
        pause(pick([0, 0, 100, 200]));
        say(pick(FUZZ_WRONG), null, { count: pick([1, 1, 2]), lead: pick([-300, -300, -200]) });
      }
    } else if (kind === "near") {
      const words = [...resultWords];
      const at = Math.floor(random() * words.length);
      const change = words.length === 1 ? "swap" : pick(["insert", "drop", "swap"]);
      if (change === "insert") words.splice(at, 0, pick(FUZZ_WRONG));
      else if (change === "drop") words.splice(at, 1);
      else {
        const others = FUZZ_WRONG.filter((wrong) => plain(wrong) !== plain(words[at] ?? ""));
        words[at] = others[Math.floor(random() * others.length)] ?? "Done.";
      }
      for (const word of words) say(word, null);
    } else if (kind === "wrong") {
      const count = 1 + Math.floor(random() * 3);
      for (let at = 0; at < count; at += 1) say(pick(FUZZ_WRONG), null);
    } else {
      say("", null);
    }
    story.push(kind === "result" ? "]" : kind === "near" ? ">" : "");
    previous = kind;
  }
  pause(2_000);

  // Chunks are consecutive frames, so one can end a word and begin the next.
  const pattern: ReadonlyArray<number> = pick(FUZZ_CHUNKS);
  const chunks: Array<{ readonly start: number; readonly ids: ReadonlyArray<number | null> }> = [];
  for (let frame = 0; frame < frames.length;) {
    const size = pattern[chunks.length % pattern.length] ?? 1;
    chunks.push({ start: frame * 100, ids: frames.slice(frame, frame + size) });
    frame += size;
  }
  const chunkStart = (slot: number) => chunks[slot]?.start ?? frames.length * 100;
  // In order: punctuation sent apart comes before the next word, and no piece before the last.
  for (let index = pieces.length - 2; index >= 0; index -= 1) {
    const piece = pieces[index];
    const next = pieces[index + 1];
    if (piece !== undefined && next !== undefined && Number.isNaN(piece.soundAt)) {
      piece.pos = Math.min(piece.pos, next.pos);
    }
  }
  const slots = new Map<number, Array<FuzzPiece>>();
  const slotOf: Array<number> = [];
  let lastSlot = 0;
  for (const [index, piece] of pieces.entries()) {
    piece.pos = Math.max(piece.pos, pieces[index - 1]?.pos ?? piece.pos);
    // Latest: before any chunk that starts after it. Earliest: before the chunk holding it, yet
    // never more than 0.7 s of audio before its word's sound.
    let latest = chunks.findIndex((chunk) => chunk.start > piece.pos);
    if (latest === -1) latest = chunks.length;
    let earliest = chunks.findIndex((chunk) => chunk.start + chunk.ids.length * 100 > piece.pos);
    if (earliest === -1) earliest = chunks.length;
    while (
      earliest < latest &&
      !Number.isNaN(piece.soundAt) &&
      chunkStart(earliest) < piece.soundAt - 700
    ) {
      earliest += 1;
    }
    const roll = random();
    const chosen =
      roll < 0.45
        ? latest
        : roll < 0.7
          ? earliest
          : earliest + Math.floor(random() * (latest - earliest + 1));
    const slot = Math.max(lastSlot, Math.min(latest, chosen));
    lastSlot = slot;
    slotOf[index] = slot;
    slots.set(slot, [...(slots.get(slot) ?? []), piece]);
  }

  const relay = makeResultRelay();
  const played: Array<number> = [];
  const take = (step: RelayStep | null) => {
    for (const chunk of step?.play ?? []) {
      for (const id of chunk.pcm.split(",")) if (id !== "") played.push(Number(id));
    }
  };
  // The result goes in before the voice starts saying it, as when it comes back from Claude; now
  // and then anywhere, as when the voice guesses it first.
  const sayingSlot = slotOf[firstSayingPiece ?? pieces.length] ?? chunks.length;
  const startSlot =
    random() < 0.1
      ? Math.floor(random() * (chunks.length + 1))
      : Math.floor(random() * (sayingSlot + 1));
  const startFirst = startSlot === sayingSlot || random() < 0.5;
  const speed = pick([1, 1, 1, 2, 4]);
  story.push(`chunks ${pattern.join(",")} x${speed} start@${startSlot}${startFirst ? "" : "+"}`);
  let clock = 1_000;
  let nextTick = clock;
  const tickUntil = (nowMs: number) => {
    for (; nextTick <= nowMs; nextTick += 200) take(relay.tick());
  };
  for (let slot = 0; slot <= chunks.length; slot += 1) {
    if (slot === startSlot && startFirst) relay.start(result);
    for (const piece of slots.get(slot) ?? []) {
      take(relay.text({ text: piece.text, start: piece.start, end: piece.end }, clock));
    }
    if (slot === startSlot && !startFirst) relay.start(result);
    const chunk = chunks[slot];
    if (chunk === undefined) break;
    const roll = random();
    // A stall now and then, and bursts, where chunks come with no time between them.
    if (roll < 0.03) clock += 1_000 + Math.floor(random() * 1_500);
    else if (roll > 0.15) clock += (chunk.ids.length * 100) / speed;
    tickUntil(clock);
    const pcm = chunk.ids.map((id) => (id === null ? "" : String(id))).join(",");
    const level = chunk.ids.some((id) => id !== null) ? 3_000 : 0;
    take(relay.audio({ pcm, durationMs: chunk.ids.length * 100, level }, clock));
  }
  tickUntil(clock + 3_000);

  const counts = new Map<number, number>();
  for (const id of played) counts.set(id, (counts.get(id) ?? 0) + 1);
  const playedSayings = new Set<number>();
  for (const id of counts.keys()) {
    const saying = sounds[id]?.saying;
    if (saying !== null && saying !== undefined) playedSayings.add(saying);
  }
  const failures: Array<string> = [];
  for (const [id, count] of counts) {
    const sound = sounds[id];
    if (sound === undefined || sound.saying !== null) continue;
    // A click, a sound with no words such as a breath, may play among or beside the whole result
    // (checked below), never on its own or in place of a word.
    if (sound.text === "" && playedSayings.size > 0) continue;
    const name = sound.text === "" ? "a click on its own" : JSON.stringify(sound.text);
    failures.push(`played ${name} (${count}/${sound.frames})`);
  }
  if (playedSayings.size > 1) failures.push("played two sayings");
  for (const saying of playedSayings) {
    for (const [id, sound] of sounds.entries()) {
      const count = counts.get(id) ?? 0;
      if (sound.saying === saying && count !== sound.frames) {
        failures.push(`played ${JSON.stringify(sound.text)} in part (${count}/${sound.frames})`);
      }
    }
  }
  const { stretches, starts, notPlayed } = relay.heard();
  return {
    failures,
    played: counts.size > 0,
    story: `${result} :: ${story.filter((part) => part !== "").join(" ")} || stretches ${stretches} | starts ${starts} | refused ${notPlayed}`,
  };
};

describe("result relay on random speech", () => {
  it("never plays a sample of a wrong word or part of a saying, over thousands of seeded cases", () => {
    const failed: Array<string> = [];
    let played = 0;
    for (let seed = 1; seed <= FUZZ_CASES; seed += 1) {
      const outcome = fuzzCase(seed);
      if (outcome.played) played += 1;
      if (outcome.failures.length > 0) {
        failed.push(`seed ${seed}: ${outcome.failures.join("; ")} | ${outcome.story}`);
      }
    }
    assert.deepStrictEqual(failed.slice(0, 8), [], `${failed.length} of ${FUZZ_CASES} went wrong`);
    // A relay that never plays would pass the rest.
    assert.isAbove(played, FUZZ_CASES / 20, `${played} of ${FUZZ_CASES} played`);
  });
});
