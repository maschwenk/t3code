import { assert, describe, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";
import {
  CEO_VOICE_MAX_AUDIO_BYTES,
  CEO_VOICE_MAX_EVENTS_PER_SEND,
  CeoVoiceSendInput,
  CeoVoiceServerEvent,
} from "./ceoVoice.ts";

const decodeSend = Schema.decodeUnknownExit(CeoVoiceSendInput);
const ServerFrame = Schema.fromJsonString(CeoVoiceServerEvent);
const encodeFrame = Schema.encodeSync(ServerFrame);
const decodeFrame = Schema.decodeSync(ServerFrame);

/** Base64 of `bytes` zero bytes. */
const pcm = (bytes: number) =>
  "AAAA".repeat(Math.floor(bytes / 3)) + ["", "AA==", "AAA="][bytes % 3];

describe("ceo.voice.send", () => {
  it("carries mic audio, read-aloud mute, typed text and taps in one ordered batch", () => {
    const decoded = decodeSend({
      voiceSessionId: "voice-1",
      seq: 0,
      events: [
        { type: "audio", pcm: pcm(960), speech: true },
        { type: "mute" },
        { type: "typed", text: "  snooze it until Monday  " },
        { type: "wake" },
        { type: "playback", playing: false },
      ],
    });
    assert.isTrue(Exit.isSuccess(decoded));
    if (Exit.isSuccess(decoded)) {
      assert.deepStrictEqual(decoded.value.events[2], {
        type: "typed",
        text: "snooze it until Monday",
      });
    }
  });

  it("refuses more than half a second of audio per event and oversized batches", () => {
    const send = (events: ReadonlyArray<unknown>) =>
      decodeSend({ voiceSessionId: "voice-1", seq: 3, events });
    assert.isTrue(Exit.isSuccess(send([{ type: "audio", pcm: pcm(CEO_VOICE_MAX_AUDIO_BYTES) }])));
    assert.isTrue(
      Exit.isFailure(send([{ type: "audio", pcm: pcm(CEO_VOICE_MAX_AUDIO_BYTES + 3) }])),
    );
    assert.isTrue(
      Exit.isFailure(
        send(Array.from({ length: CEO_VOICE_MAX_EVENTS_PER_SEND + 1 }, () => ({ type: "wake" }))),
      ),
    );
    assert.isTrue(Exit.isFailure(send([{ type: "typed", text: "   " }])));
    assert.isTrue(Exit.isFailure(decodeSend({ voiceSessionId: "voice-1", seq: -1, events: [] })));
  });
});

describe("ceo.voice.connect events", () => {
  it("round-trip through JSON as the WebSocket carries them", () => {
    const events: ReadonlyArray<CeoVoiceServerEvent> = [
      { type: "state", state: "asleep", muted: true, note: "Hung up after a quiet minute." },
      { type: "audio.drop" },
      { type: "transcript", turn: 4, speaker: "user", via: "typed", text: "snooze it" },
      {
        type: "action",
        threadId: ThreadId.make("thread:voice"),
        title: "Fix the flaky login test",
        outcome: "pending",
        summary: "Merge it",
        actionId: "action:1",
        commitsAt: "2026-12-10T15:00:05.000Z",
      },
      { type: "usage", sessionSeconds: 61, todaySeconds: 900, todayUsd: 0.75, capUsd: 20 },
    ];
    for (const event of events) {
      assert.deepStrictEqual(decodeFrame(encodeFrame(event)), event);
    }
  });
});
