import type { CeoVoiceBubble } from "@t3tools/client-runtime/ceo-voice";
import { describe, expect, it } from "vite-plus/test";

import { ceoVoiceBubbleParts, createCeoVoiceHeard } from "./ceoVoiceHeard";

const WORD_MS = 300;
const CHUNK_MS = 100;
/** The realtime endpoint sends a word's text this much audio before the word. */
const TEXT_LEAD_MS = 350;

/**
 * Streams one voice answer the way the server relays it: 100 ms audio chunks, each word's text
 * arriving 350 ms of audio before the word starts. Chunks before `refusedUntilMs` reach speakers
 * that refuse them. Returns the bubbles after each change.
 */
function stream(
  heard: ReturnType<typeof createCeoVoiceHeard>,
  turn: number,
  words: ReadonlyArray<string>,
  options: {
    readonly before?: ReadonlyArray<CeoVoiceBubble>;
    readonly refusedUntilMs?: number;
  } = {},
): ReadonlyArray<CeoVoiceBubble> {
  let bubbles = options.before ?? [];
  let text = bubbles.find((bubble) => bubble.turn === turn)?.text ?? "";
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
    heard.audio(CHUNK_MS, audioMs >= (options.refusedUntilMs ?? 0));
  }
  return bubbles;
}

const voice = (text: string, turn = 0): CeoVoiceBubble => ({
  turn,
  speaker: "assistant",
  via: "voice",
  text,
});

const parts = (heard: ReturnType<typeof createCeoVoiceHeard>, bubble: CeoVoiceBubble) =>
  ceoVoiceBubbleParts(bubble.text, heard.unheard().get(bubble.turn)).map(
    (part) => `${part.heard ? "heard" : "unheard"}: ${part.text}`,
  );

const CARD_READ = "Fix the flaky checkout test. It read the clock twice."
  .split(/(?<= )/u)
  .filter((word) => word !== "");

describe("createCeoVoiceHeard", () => {
  it("dims only words whose audio all came after playback stopped when the user talks over it", () => {
    const heard = createCeoVoiceHeard();
    const [bubble] = stream(heard, 0, CARD_READ);
    // The whole read arrived (faster than it plays); the user talked 1.3 s into it. "It read"
    // started after that, but its text came before the stop, so its audio may have too.
    const receivedMs = CARD_READ.length * WORD_MS;
    heard.cut(receivedMs - 1_300, true);
    expect(parts(heard, bubble!)).toEqual([
      "heard: Fix the flaky checkout test. It read ",
      "unheard: the clock twice.",
    ]);
  });

  it("keeps an answer whole when the user talks after it finished playing", () => {
    const heard = createCeoVoiceHeard();
    const [bubble] = stream(heard, 0, CARD_READ);
    heard.cut(0, true);
    expect(parts(heard, bubble!)).toEqual([
      "heard: Fix the flaky checkout test. It read the clock twice.",
    ]);
  });

  it("keeps the last words heard when little audio followed them and all of it played", () => {
    const heard = createCeoVoiceHeard();
    heard.transcript([voice("Done.")]);
    heard.audio(200, true);
    heard.cut(0, true);
    expect(parts(heard, voice("Done."))).toEqual(["heard: Done."]);
  });

  it("keeps a result heard when its audio came before its text and the user talked over it partway", () => {
    const heard = createCeoVoiceHeard();
    heard.transcript([voice("Okay.")]);
    heard.audio(600, true);
    // A confirmed result: all of its audio in one burst, then its text.
    const result = voice("Sending option two: ship now, fix contrast later.", 1);
    heard.audio(3_000, true);
    heard.transcript([voice("Okay."), result]);
    heard.cut(2_000, true);
    expect(parts(heard, result)).toEqual([
      "heard: Sending option two: ship now, fix contrast later.",
    ]);
  });

  it("counts a word playback stopped inside as heard, though its text came in pieces", () => {
    const heard = createCeoVoiceHeard();
    heard.transcript([voice("Fix the ")]);
    heard.audio(500, true);
    heard.transcript([voice("Fix the Snooz")]);
    heard.audio(300, true);
    heard.transcript([voice("Fix the Snoozing it")]);
    heard.audio(1_000, true);
    // Playback stopped at 0.5 s, when "Snooz" came: the word had begun, so all of it counts heard.
    heard.cut(1_300, true);
    expect(parts(heard, voice("Fix the Snoozing it"))).toEqual([
      "heard: Fix the Snoozing",
      "unheard:  it",
    ]);
  });

  it("dims a word that came in two pieces whole when none of it played", () => {
    const heard = createCeoVoiceHeard();
    heard.transcript([voice("Fix ")]);
    heard.audio(300, true);
    heard.transcript([voice("Fix the ")]);
    // The speakers went quiet here, and refused everything after.
    heard.audio(300, false);
    heard.transcript([voice("Fix the Snooz")]);
    heard.audio(300, false);
    heard.transcript([voice("Fix the Snoozing it")]);
    heard.audio(1_100, false);
    heard.cut(0, true);
    expect(parts(heard, voice("Fix the Snoozing it"))).toEqual([
      "heard: Fix the ",
      "unheard: Snoozing it",
    ]);
  });

  it("dims a read the speakers refused as one stretch, so it says not heard once", () => {
    const heard = createCeoVoiceHeard();
    const [bubble] = stream(heard, 0, CARD_READ, { refusedUntilMs: Number.POSITIVE_INFINITY });
    heard.cut(0, true);
    expect(parts(heard, bubble!)).toEqual([
      "unheard: Fix the flaky checkout test. It read the clock twice.",
    ]);
  });

  it("keeps the words that played once the speakers came back", () => {
    const heard = createCeoVoiceHeard();
    const [bubble] = stream(heard, 0, CARD_READ, { refusedUntilMs: 1_500 });
    heard.cut(0, true);
    expect(parts(heard, bubble!)).toEqual([
      "unheard: Fix the ",
      "heard: flaky checkout test. It read the clock twice.",
    ]);
  });

  it("keeps what the voice says after a cut in the same bubble, when it plays", () => {
    const heard = createCeoVoiceHeard();
    const first = stream(heard, 0, CARD_READ);
    heard.cut(CARD_READ.length * WORD_MS - 1_300, true);
    // A cough cut the voice, but no words of the user's started a new bubble: the voice goes on.
    const [bubble] = stream(heard, 0, ["Sorry, ", "go ", "on."], { before: first });
    heard.cut(0, true);
    expect(parts(heard, bubble!)).toEqual([
      "heard: Fix the flaky checkout test. It read ",
      "unheard: the clock twice.",
      "heard: Sorry, go on.",
    ]);
  });

  it("forgets a bubble once it scrolls away", () => {
    const heard = createCeoVoiceHeard();
    stream(heard, 0, CARD_READ);
    heard.cut(1_000, true);
    expect(heard.unheard().has(0)).toBe(true);
    heard.transcript([{ turn: 1, speaker: "user", via: "voice", text: "Skip it." }]);
    expect(heard.unheard().has(0)).toBe(false);
  });
});
