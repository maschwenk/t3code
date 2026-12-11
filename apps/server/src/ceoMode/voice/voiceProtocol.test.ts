import { CEO_VOICE_BYTES_PER_MS, CEO_VOICE_MAX_AUDIO_BYTES } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  base64ByteLength,
  decodeClientPcm,
  liveSessionsUrl,
  nextSpeechState,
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

  it("knows a chunk's length from its base64 without decoding it", () => {
    for (const length of [0, 2, 4, 6, 480, 4_800]) {
      assert.strictEqual(base64ByteLength(base64(new Uint8Array(length))), length);
    }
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
