import type { CeoVoiceBubble } from "@t3tools/client-runtime/ceo-voice";
import { describe, expect, it } from "vite-plus/test";

import { ceoVoiceBubbleParts, createCeoVoiceHeard } from "./ceoVoiceHeard";

const WORD_MS = 300;
const CHUNK_MS = 100;
/** The realtime endpoint sends a word's text this much audio before the word. */
const TEXT_LEAD_MS = 350;

/**
 * Streams one voice answer the way the server relays it: 100 ms audio chunks, each word's text
 * arriving 350 ms of audio before the word starts. Returns the bubbles after each change.
 */
function stream(
  heard: ReturnType<typeof createCeoVoiceHeard>,
  turn: number,
  words: ReadonlyArray<string>,
  before: ReadonlyArray<CeoVoiceBubble> = [],
): ReadonlyArray<CeoVoiceBubble> {
  let text = before.find((bubble) => bubble.turn === turn)?.text ?? "";
  let bubbles = before;
  let next = 0;
  const totalMs = words.length * WORD_MS;
  for (let audioMs = 0; audioMs < totalMs; audioMs += CHUNK_MS) {
    while (next < words.length && next * WORD_MS - TEXT_LEAD_MS <= audioMs) {
      text += words[next]!;
      next += 1;
      bubbles = [
        ...bubbles.filter((bubble) => bubble.turn !== turn),
        { turn, speaker: "assistant", via: "voice", text },
      ];
      heard.transcript(bubbles);
    }
    heard.audio(CHUNK_MS);
  }
  return bubbles;
}

const parts = (heard: ReturnType<typeof createCeoVoiceHeard>, bubble: CeoVoiceBubble) =>
  ceoVoiceBubbleParts(bubble.text, heard.unheard().get(bubble.turn)).map(
    (part) => `${part.heard ? "heard" : "unheard"}: ${part.text}`,
  );

const CARD_READ = "Fix the flaky checkout test. It read the clock twice."
  .split(/(?<= )/u)
  .filter((word) => word !== "");

describe("createCeoVoiceHeard", () => {
  it("marks the words that never played when the user talks over the voice", () => {
    const heard = createCeoVoiceHeard();
    const [bubble] = stream(heard, 0, CARD_READ);
    // The whole read arrived (faster than it plays); the user talked 1.3 s into it.
    const receivedMs = CARD_READ.length * WORD_MS;
    heard.cut(receivedMs - 1_300);
    expect(parts(heard, bubble!)).toEqual([
      "heard: Fix the flaky checkout test. ",
      "unheard: It read the clock twice.",
    ]);
  });

  it("keeps an answer whole when the user talks after it finished playing", () => {
    const heard = createCeoVoiceHeard();
    const [bubble] = stream(heard, 0, CARD_READ);
    heard.cut(0);
    expect(parts(heard, bubble!)).toEqual([
      "heard: Fix the flaky checkout test. It read the clock twice.",
    ]);
  });

  it("counts a word playback stopped inside as heard, though its text came in pieces", () => {
    const heard = createCeoVoiceHeard();
    const voice = (text: string): CeoVoiceBubble => ({
      turn: 0,
      speaker: "assistant",
      via: "voice",
      text,
    });
    heard.transcript([voice("Fix the ")]);
    heard.audio(500);
    heard.transcript([voice("Fix the Snooz")]);
    heard.audio(300);
    heard.transcript([voice("Fix the Snoozing it")]);
    heard.audio(1_000);
    // Playback reached 1 s: past where "Snooz" was placed (500 ms), short of "ing it" (800 ms).
    heard.cut(800);
    expect(parts(heard, voice("Fix the Snoozing it"))).toEqual([
      "heard: Fix the Snoozing",
      "unheard:  it",
    ]);
  });

  it("keeps what the voice says after a cut in the same bubble, when it plays", () => {
    const heard = createCeoVoiceHeard();
    const first = stream(heard, 0, CARD_READ);
    heard.cut(CARD_READ.length * WORD_MS - 1_300);
    // A cough cut the voice, but no words of the user's started a new bubble: the voice goes on.
    const [bubble] = stream(heard, 0, ["Sorry, ", "go ", "on."], first);
    expect(parts(heard, bubble!)).toEqual([
      "heard: Fix the flaky checkout test. ",
      "unheard: It read the clock twice.",
      "heard: Sorry, go on.",
    ]);
  });

  it("forgets a bubble once it scrolls away", () => {
    const heard = createCeoVoiceHeard();
    stream(heard, 0, CARD_READ);
    heard.cut(1_000);
    expect(heard.unheard().has(0)).toBe(true);
    heard.transcript([{ turn: 1, speaker: "user", via: "voice", text: "Skip it." }]);
    expect(heard.unheard().has(0)).toBe(false);
  });
});
