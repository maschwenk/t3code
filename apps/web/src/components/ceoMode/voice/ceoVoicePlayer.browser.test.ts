import { expect, it, vi } from "vite-plus/test";

import { bytesToBase64, CEO_VOICE_RATE } from "./ceoVoicePcm";
import { createCeoVoicePlayer } from "./ceoVoicePlayer";

const RENDER_RATE = 48_000;

/** Base64 PCM16 holding `seconds` of one steady level, as the server sends the voice. */
function steadyPcm(seconds: number, level: number): string {
  const samples = new Int16Array(Math.round(CEO_VOICE_RATE * seconds)).fill(level);
  return bytesToBase64(new Uint8Array(samples.buffer));
}

/** Seconds of output louder than `floor`, and where the loud part starts and ends. */
function loudSpan(rendered: AudioBuffer, floor = 0.05) {
  const data = rendered.getChannelData(0);
  let first = -1;
  let last = -1;
  let loud = 0;
  for (let i = 0; i < data.length; i++) {
    if (Math.abs(data[i]!) <= floor) continue;
    if (first === -1) first = i;
    last = i;
    loud++;
  }
  return { first: first / RENDER_RATE, last: last / RENDER_RATE, seconds: loud / RENDER_RATE };
}

it("plays chunks that arrive in bursts back to back, without a gap, and reports when it ran dry", async () => {
  const context = new OfflineAudioContext(1, RENDER_RATE, RENDER_RATE);
  const playing = vi.fn<(playing: boolean) => void>();
  const player = createCeoVoicePlayer({ context, onPlayingChange: playing, cueMuted: () => false });
  for (let chunk = 0; chunk < 5; chunk++) player.play(steadyPcm(0.08, 16_000));

  const span = loudSpan(await context.startRendering());
  // 5 chunks of 80 ms: 400 ms of sound in one piece, starting 50 ms in.
  expect(span.first).toBeCloseTo(0.05, 2);
  expect(span.seconds).toBeCloseTo(0.4, 2);
  expect(span.last - span.first).toBeCloseTo(0.4, 2);
  await vi.waitFor(() => expect(playing.mock.calls).toEqual([[true], [false]]));
});

it("drops everything queued the moment the user talks over the voice, then plays the next answer", async () => {
  const context = new OfflineAudioContext(1, RENDER_RATE * 2, RENDER_RATE);
  const playing = vi.fn<(playing: boolean) => void>();
  const player = createCeoVoicePlayer({ context, onPlayingChange: playing, cueMuted: () => false });
  // A long answer, queued faster than real time, as the server sends it.
  for (let chunk = 0; chunk < 10; chunk++) player.play(steadyPcm(0.1, 16_000));
  void context.suspend(0.3).then(() => {
    player.clear();
    // The next answer arrives after the barge-in and plays at once.
    player.play(steadyPcm(0.2, -16_000));
    void context.resume();
  });

  const rendered = await context.startRendering();
  const data = rendered.getChannelData(0);
  const at = (seconds: number) => data[Math.round(seconds * RENDER_RATE)]!;
  expect(at(0.2)).toBeGreaterThan(0.4);
  // The interrupted answer is gone; the new one starts within the scheduling lead.
  expect(at(0.33)).toBe(0);
  expect(at(0.45)).toBeLessThan(-0.4);
  expect(loudSpan(rendered).last).toBeCloseTo(0.55, 1);
  await vi.waitFor(() => expect(playing.mock.calls).toEqual([[true], [false], [true], [false]]));
});

it("plays a soft working sound while asked, never over speech, and not when CEO mode's sounds are muted", async () => {
  const context = new OfflineAudioContext(1, RENDER_RATE * 2, RENDER_RATE);
  const player = createCeoVoicePlayer({
    context,
    onPlayingChange: () => {},
    cueMuted: () => false,
  });
  player.setWorkingCue(true);
  void context.suspend(1.2).then(() => {
    player.play(steadyPcm(0.2, 16_000));
    void context.resume();
  });
  const rendered = await context.startRendering();
  const data = rendered.getChannelData(0);
  const peak = (from: number, to: number) => {
    let max = 0;
    for (let i = Math.round(from * RENDER_RATE); i < Math.round(to * RENDER_RATE); i++) {
      max = Math.max(max, Math.abs(data[i]!));
    }
    return max;
  };
  // Quiet: well under the voice's level, but there.
  expect(peak(0, 1.1)).toBeGreaterThan(0.01);
  expect(peak(0, 1.1)).toBeLessThan(0.1);
  // Speech stopped it for good: nothing after the answer ends.
  expect(peak(1.6, 2)).toBe(0);

  const mutedContext = new OfflineAudioContext(1, RENDER_RATE, RENDER_RATE);
  const muted = createCeoVoicePlayer({
    context: mutedContext,
    onPlayingChange: () => {},
    cueMuted: () => true,
  });
  muted.setWorkingCue(true);
  expect(loudSpan(await mutedContext.startRendering(), 0).seconds).toBe(0);
});
