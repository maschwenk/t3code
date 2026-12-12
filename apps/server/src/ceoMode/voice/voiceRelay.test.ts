import { assert, describe, it } from "@effect/vitest";

import { makeResultRelay, type RelayStep } from "./voiceRelay.ts";

const MERGE = "Sending option one: merge the fix.";

/**
 * What the voice says: words, a pause in ms, `{ timeline }` moving the transcript's timeline on
 * with no pause in the audio, as the endpoint does inside speech, or `{ gone }` ms of no audio.
 */
type Part = string | number | { readonly timeline: number } | { readonly gone: number };

/**
 * The voice saying `script` while `result` is checked, the way CeoVoice.test.ts has the endpoint
 * send it: 100 ms chunks in real time, a word 200 to 400 ms by its length, "~" 100 ms of noise,
 * each word's transcript `leadMs` ahead of its audio with its span on the timeline in 200 ms
 * steps, and a tick every 200 ms. What played, word by word, what was shown, and why not.
 */
const relayed = (result: string, script: ReadonlyArray<Part>, leadMs = 300) => {
  const relay = makeResultRelay();
  relay.start(result, 0);
  const names: Array<string> = [];
  const frames: Array<number | "pause" | "gone"> = [];
  const pieces: Array<{ frame: number; text: string; start: number; end: number }> = [];
  let shift = 0;
  for (const part of script) {
    if (typeof part === "number") {
      for (let at = 0; at < part; at += 100) frames.push("pause");
      continue;
    }
    if (typeof part !== "string") {
      if ("gone" in part) for (let at = 0; at < part.gone; at += 100) frames.push("gone");
      else shift += part.timeline;
      continue;
    }
    for (const word of part.split(" ")) {
      const parts = word.split("|");
      const whole = parts.join("");
      const chunks = whole === "~" ? 1 : whole.length <= 3 ? 2 : whole.length <= 6 ? 3 : 4;
      const id = names.push(whole) - 1;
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
    for (const chunk of step?.play ?? []) if (chunk.pcm !== "") played.push(Number(chunk.pcm));
    shown += step?.shown ?? "";
  };
  const lead = Math.round(leadMs / 100);
  for (let step = -10; step < frames.length + 20; step += 1) {
    const nowMs = 1_000 + step * 100;
    for (const piece of pieces) {
      if (piece.frame - lead === step) take(relay.text(piece, nowMs));
    }
    const frame = frames[step];
    if (frame !== undefined && frame !== "gone") {
      const silent = frame === "pause";
      take(
        relay.audio(
          { pcm: silent ? "" : String(frame), durationMs: 100, level: silent ? 0 : 3_000 },
          nowMs,
        ),
      );
    }
    if (step % 2 === 0) take(relay.tick(nowMs));
  }
  return {
    words: played
      .filter((id, index) => played[index - 1] !== id)
      .map((id) => names[id])
      .join(" "),
    shown: shown.trim(),
    whys: String(relay.heard().notPlayed),
  };
};

describe("result relay", () => {
  it("plays exactly the result's audio when the voice says it between pauses", () => {
    const { words, shown } = relayed(MERGE, ["Merged.", 800, MERGE, 1_000]);
    assert.strictEqual(words, MERGE);
    assert.strictEqual(shown, MERGE);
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

  it("plays nothing when a word of the voice's own may close the result's audio, noise after or not", () => {
    // A click after the pause could stand for "Done.", which is in the result's audio.
    const clicked = relayed(MERGE, [MERGE, { timeline: 200 }, "Done.", 300, "~", 1_000], 0);
    assert.strictEqual(clicked.words, "");
    assert.include(clicked.whys, "the word after it may be in its audio");
    assert.strictEqual(relayed(MERGE, [MERGE, { timeline: 200 }, "No.", 1_000]).words, "");
  });

  it("plays none of the audio that comes back right after the stream went quiet", () => {
    const { words } = relayed(MERGE, [MERGE, { gone: 1_000 }, "Merged!", 1_000]);
    assert.strictEqual(words, MERGE);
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

  it("counts a whole saying as under way while its audio is judged, however long ago its last word came", () => {
    const relay = makeResultRelay();
    relay.start(MERGE, 0);
    const spoken = MERGE.split(" ");
    for (const [index, text] of spoken.entries()) {
      relay.text({ text: ` ${text}`, start: index * 300, end: index * 300 + 300 }, index * 300);
    }
    for (let at = 300; at <= 2_100; at += 100) {
      relay.audio({ pcm: "a", durationMs: 100, level: 3_000 }, at);
    }
    // The stream stalls before the pause that would end its audio, past when its last word came.
    for (let at = 2_300; at <= 2_900; at += 200) relay.tick(at);
    assert.isTrue(relay.saying(3_050));
    assert.isFalse(relay.said());
    assert.isNotEmpty(relay.tick(3_100).play);
    assert.isTrue(relay.said());
  });
});
