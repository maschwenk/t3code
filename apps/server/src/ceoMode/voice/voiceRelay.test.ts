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
  relay.start(result, 0);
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
    for (const delivery of [{}, ...BUNCHED]) {
      const { words, shown } = relayed(MERGE, ["Merged.", 800, MERGE, 1_000], delivery);
      assert.strictEqual(words, MERGE, JSON.stringify(delivery));
      assert.strictEqual(shown, MERGE);
    }
  });

  it("plays a result whose first words both came as its audio started, the timeline breaking between them", () => {
    // As live: "Sending" and "option" could each start the audio by when they came; the first
    // does, since it came well after the audio before had ended.
    const { words } = relayed(MERGE, [
      "Merged.",
      800,
      "Sending",
      { timeline: 200 },
      "option one: merge the fix.",
      1_000,
    ]);
    assert.strictEqual(words, MERGE);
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
    relay.start(MERGE, 0);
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
    relay.start(MERGE, 0);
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
    for (let at = 3_200; at <= 3_400; at += 100) {
      relay.audio({ pcm: "", durationMs: 100, level: 0 }, at);
    }
    assert.isTrue(relay.said());
  });
});
