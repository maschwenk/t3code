import { CEO_VOICE_BYTES_PER_MS, CEO_VOICE_MAX_AUDIO_BYTES } from "@t3tools/contracts/ceoVoice";
import { assert, describe, it } from "@effect/vitest";

import {
  answerFinished,
  decodeClientPcm,
  liveSessionsUrl,
  nextOutputState,
  nextSpeechState,
  OUTPUT_IDLE,
  outputBargeIn,
  outputCut,
  outputCutOver,
  outputDropping,
  outputHold,
  outputPlayback,
  outputRelease,
  outputTalkingUntil,
  type OutputState,
  parseLiveEvent,
  pcmDurationMs,
  pcmLevel,
  QUIET,
  type SpeechState,
} from "./voiceProtocol.ts";

/** `ms` of 16-bit PCM at 24 kHz whose samples alternate between +amplitude and -amplitude. */
function tone(ms: number, amplitude: number): Uint8Array {
  const bytes = new Uint8Array(ms * CEO_VOICE_BYTES_PER_MS);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < bytes.length / 2; index++) {
    view.setInt16(index * 2, index % 2 === 0 ? amplitude : -amplitude, true);
  }
  return bytes;
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("client audio", () => {
  it("decodes whole 16-bit samples up to half a second", () => {
    const halfSecond = tone(500, 1_000);
    assert.strictEqual(decodeClientPcm(base64(halfSecond))?.length, CEO_VOICE_MAX_AUDIO_BYTES);
    assert.strictEqual(pcmDurationMs(halfSecond.length), 500);
  });

  it("refuses audio a relay must not forward: half samples, non-base64 text, or too much", () => {
    assert.isNull(decodeClientPcm(""));
    assert.isNull(decodeClientPcm(base64(new Uint8Array(3))));
    // Node's decoder would skip the `!` and decode the rest.
    assert.isNull(decodeClientPcm("AAAA!AAA"));
    assert.isNull(decodeClientPcm(base64(tone(520, 1_000))));
  });

  it("measures loudness as the root mean square of the samples", () => {
    assert.strictEqual(pcmLevel(tone(20, 0)), 0);
    assert.strictEqual(pcmLevel(tone(20, 1_200)), 1_200);
    assert.strictEqual(pcmLevel(new Uint8Array(0)), 0);
  });
});

describe("speech detection", () => {
  const feed = (state: SpeechState, chunks: ReadonlyArray<[number, number, boolean?]>) => {
    let current = state;
    const changes: Array<string> = [];
    for (const [durationMs, level, hint] of chunks) {
      const next = nextSpeechState(current, {
        durationMs,
        level,
        ...(hint === undefined ? {} : { hint }),
      });
      if (next.started) changes.push("started");
      if (next.ended) changes.push("ended");
      current = next.state;
    }
    return { state: current, changes };
  };

  it("ignores a click, and starts once the user keeps talking", () => {
    const click = feed(QUIET, [
      [40, 3_000],
      [40, 20],
    ]);
    assert.deepStrictEqual(click.changes, []);
    const talk = feed(click.state, [
      [40, 3_000],
      [40, 3_000],
    ]);
    assert.deepStrictEqual(talk.changes, ["started"]);
  });

  it("does not end speech at a pause between words, only after most of a second of quiet", () => {
    const talking = feed(QUIET, [[100, 3_000]]).state;
    const pause = feed(talking, [
      [300, 20],
      [100, 3_000],
      [600, 20],
    ]);
    assert.deepStrictEqual(pause.changes, []);
    assert.deepStrictEqual(feed(pause.state, [[100, 20]]).changes, ["ended"]);
  });

  it("follows the client's own detector over the level", () => {
    const result = feed(QUIET, [
      [20, 0, true],
      [20, 9_000, false],
    ]);
    assert.deepStrictEqual(result.changes, ["started", "ended"]);
  });
});

describe("assistant audio relay", () => {
  const SPEECH = { durationMs: 100, level: 3_000 };
  const SILENCE = { durationMs: 100, level: 0 };
  /** Feeds chunks arriving at the given times; returns which were relayed. */
  const relay = (state: OutputState, chunks: ReadonlyArray<[number, typeof SPEECH]>) => {
    let current = state;
    const relayed: Array<boolean> = [];
    for (const [nowMs, chunk] of chunks) {
      const step = nextOutputState(current, chunk, nowMs);
      current = step.state;
      relayed.push(step.relay);
    }
    return { state: current, relayed };
  };

  it("relays an answer with its pauses, but not the silence the endpoint streams between answers", () => {
    assert.deepStrictEqual(relay(OUTPUT_IDLE, [[1_000, SILENCE]]).relayed, [false]);
    // Answers arrive faster than they play; the voice is talking until the last word has played.
    const answer = relay(OUTPUT_IDLE, [
      [1_000, SPEECH],
      [1_010, SPEECH],
    ]);
    assert.strictEqual(answer.state.speechEnd, 1_200);
    const after = relay(
      answer.state,
      Array.from({ length: 14 }, (_, index): [number, typeof SPEECH] => [
        1_020 + index * 100,
        SILENCE,
      ]),
    );
    // A second of silence after the last word is relayed as a pause, then nothing.
    assert.strictEqual(after.relayed.filter(Boolean).length, 10);
    assert.isFalse(after.relayed.at(-1));
    assert.strictEqual(after.state.speechEnd, 1_200);
  });

  it("drops the rest of an answer the user talked over, until the endpoint goes quiet", () => {
    const interrupted = outputBargeIn(OUTPUT_IDLE, 5_000);
    assert.deepStrictEqual(
      relay(interrupted, [
        [5_100, SPEECH],
        [5_200, SILENCE],
        [5_300, SPEECH],
      ]).relayed,
      [false, true, true],
    );
    // Never longer than a few seconds, so the next answer is not lost.
    assert.deepStrictEqual(relay(interrupted, [[8_100, SPEECH]]).relayed, [true]);
  });

  it("keeps dropping the interrupted answer through its pauses while the user is still talking", () => {
    let state = outputBargeIn(OUTPUT_IDLE, 5_000);
    const relayed: Array<boolean> = [];
    for (const [nowMs, chunk] of [
      [5_100, SILENCE],
      [5_200, SPEECH],
    ] as const) {
      const step = nextOutputState(state, chunk, nowMs, true);
      state = step.state;
      relayed.push(step.relay);
    }
    assert.deepStrictEqual(relayed, [false, false]);
    // Once the user stops, the next answer plays.
    assert.isTrue(nextOutputState(state, SILENCE, 5_300, false).relay);
  });

  it("holds back the voice's own words while Claude works, then relays Claude's result from its next pause", () => {
    // "Merged." said before Claude's result: in the undo window, that is a guess.
    const held = outputHold(OUTPUT_IDLE, 2_000);
    const waiting = relay(held, [
      [2_400, SPEECH],
      [2_500, SPEECH],
      [2_600, SILENCE],
    ]);
    assert.deepStrictEqual(waiting.relayed, [false, false, false]);
    assert.isTrue(outputDropping(waiting.state));
    // The result arrives while the voice is still guessing: the rest of that guess is dropped too.
    const released = outputRelease(waiting.state, 3_000);
    assert.deepStrictEqual(
      relay(released, [
        [3_000, SPEECH],
        [3_100, SILENCE],
        [3_200, SPEECH],
      ]).relayed,
      [false, false, true],
    );
    // A barge-in while held keeps the hold.
    assert.strictEqual(outputBargeIn(held, 2_200).heldSince, 2_000);
  });

  it("changes nothing on a result with no hold, and cuts a hold Claude never answers until the voice is quiet", () => {
    const talking = relay(OUTPUT_IDLE, [[1_000, SPEECH]]).state;
    assert.strictEqual(outputRelease(talking, 1_050), talking);
    const stuck = outputHold(OUTPUT_IDLE, 1_000);
    assert.deepStrictEqual(relay(stuck, [[20_000, SPEECH]]).relayed, [false]);
    // A pause in what the voice says then is not its end.
    const expired = relay(stuck, [
      [26_000, SPEECH],
      [26_100, SILENCE],
      [26_200, SPEECH],
    ]);
    assert.deepStrictEqual(expired.relayed, [false, false, false]);
    const over = outputCutOver(expired.state, 700, false);
    assert.isFalse(outputDropping(over));
    assert.isTrue(nextOutputState(over, SPEECH, 27_000).relay);
  });

  it("drops all of a cut answer, pauses too, until the voice is quiet long enough with the user not talking", () => {
    // A barge-in over what the voice says after a result: cut, not dropped until its next pause.
    const cut = outputCut(outputBargeIn(OUTPUT_IDLE, 5_000));
    assert.isNull(cut.droppingSince);
    const going = relay(cut, [
      [5_100, SPEECH],
      [5_200, SILENCE],
      [5_300, SILENCE],
      [5_400, SPEECH],
    ]);
    assert.deepStrictEqual(going.relayed, [false, false, false, false]);
    assert.isTrue(outputCutOver(going.state, 600, false).cut);
    assert.isTrue(outputCutOver(going.state, 5_000, true).cut);
    const over = outputCutOver(going.state, 700, false);
    // The next answer plays from its first chunk: nothing else of the barge-in is left.
    assert.isFalse(outputDropping(over));
    assert.isTrue(nextOutputState(over, SPEECH, 6_500).relay);
  });

  it("keeps a cut through a second barge-in, so the reply after it is not dropped too", () => {
    const cut = outputCut(outputBargeIn(OUTPUT_IDLE, 5_000));
    // The user talks again before the voice falls quiet, a stale "still playing" report or not.
    const again = outputBargeIn(outputPlayback(cut, true, 5_300), 5_400);
    assert.isTrue(again.cut);
    assert.isNull(again.droppingSince);
    const over = outputCutOver(again, 700, false);
    assert.isFalse(outputDropping(over));
    assert.isTrue(nextOutputState(over, SPEECH, 6_500).relay);
  });

  it("counts a result as said only once its audio played and paused, though its words come first", () => {
    // The result went in at 3 s; its first word's transcript arrived before any of its audio.
    const before = relay(OUTPUT_IDLE, [[1_000, SPEECH]]).state;
    assert.isFalse(answerFinished(before, { since: 3_000, said: true }, 9_000, 1_000));
    const spoken = relay(before, [
      [3_700, SPEECH],
      [3_710, SPEECH],
    ]).state;
    assert.isFalse(answerFinished(spoken, { since: 3_000, said: true }, 4_500, 1_000));
    assert.isTrue(answerFinished(spoken, { since: 3_000, said: true }, 4_900, 1_000));
    assert.isFalse(answerFinished(spoken, { since: 3_000, said: false }, 9_000, 1_000));
  });

  it("counts the voice as talking while the client says it is still playing", () => {
    const playing = outputPlayback(OUTPUT_IDLE, true, 1_000);
    assert.isAbove(outputTalkingUntil(playing), 10_000);
    assert.strictEqual(outputTalkingUntil(outputPlayback(playing, false, 1_100)), 1_100);
  });

  it("does not let a client playing the relayed pause stretch it, which would relay silence forever", () => {
    let state = relay(OUTPUT_IDLE, [[1_000, SPEECH]]).state;
    let relayed = 0;
    for (let nowMs = 1_100; nowMs < 10_000; nowMs += 100) {
      // The client reports playing whenever audio reaches it.
      const step = nextOutputState(state, SILENCE, nowMs);
      state = step.relay ? outputPlayback(step.state, true, nowMs) : step.state;
      if (step.relay) relayed += 1;
    }
    assert.isAtMost(relayed, 10);
  });
});

describe("liveSessionsUrl", () => {
  it("accepts a base URL with or without /v1, or the full sessions URL", () => {
    assert.strictEqual(
      liveSessionsUrl("https://voice.example.test"),
      "wss://voice.example.test/v1/live/sessions",
    );
    assert.strictEqual(
      liveSessionsUrl(" https://voice.example.test/v1/ "),
      "wss://voice.example.test/v1/live/sessions",
    );
    assert.strictEqual(
      liveSessionsUrl("http://127.0.0.1:9000/api/v1?ignored=1"),
      "ws://127.0.0.1:9000/api/v1/live/sessions",
    );
    assert.strictEqual(
      liveSessionsUrl("wss://voice.example.test/v1/live/sessions"),
      "wss://voice.example.test/v1/live/sessions",
    );
  });

  it("refuses what is not a web URL, and credentials in the URL", () => {
    assert.isNull(liveSessionsUrl("voice.example.test"));
    assert.isNull(liveSessionsUrl("ftp://voice.example.test"));
    assert.isNull(liveSessionsUrl("https://user:secret@voice.example.test"));
  });
});

describe("parseLiveEvent", () => {
  it("reads the endpoint events CEO mode uses", () => {
    assert.deepStrictEqual(parseLiveEvent(`{"type":"session.output_audio.delta","delta":"AAAA"}`), {
      type: "session.output_audio.delta",
      delta: "AAAA",
    });
    assert.deepStrictEqual(
      parseLiveEvent(`{"type":"session.closed","reason":"expired","usage":{"seconds":12.5}}`),
      { type: "session.closed", reason: "expired", usage: { seconds: 12.5 } },
    );
    assert.deepStrictEqual(
      parseLiveEvent(
        `{"type":"session.delegation.created","delegation":{"id":"del_1","status":"open"},"event_id":"e1"}`,
      ),
      { type: "session.delegation.created", delegation: { id: "del_1" } },
    );
    assert.strictEqual(
      parseLiveEvent(`{"type":"error","error":{"message":"bad event","client_event_id":"x_1"}}`)
        ?.type,
      "error",
    );
  });

  it("drops frames it does not use instead of failing", () => {
    assert.isNull(parseLiveEvent(`{"type":"session.output_audio.done"}`));
    assert.isNull(parseLiveEvent(`{"type":"session.usage.updated","usage":{}}`));
    assert.isNull(parseLiveEvent("not json"));
  });
});
