import { describe, expect, it } from "vite-plus/test";

import { encodeWav, renderCeoCue } from "./ceoMotivatorSounds.ts";

const peak = (samples: Float32Array) =>
  samples.reduce((largest, sample) => Math.max(largest, Math.abs(sample)), 0);

describe("renderCeoCue", () => {
  it("renders each sound silent at both ends, so it never clicks, and below full scale", () => {
    for (const [cue, seconds] of [
      ["backToWork", 0.415],
      ["newHigh", 1.06],
    ] as const) {
      const samples = renderCeoCue(cue, 48_000);
      expect(samples.length / 48_000).toBeCloseTo(seconds, 3);
      expect(Math.abs(samples[0]!)).toBeLessThan(0.01);
      expect(Math.abs(samples.at(-1)!)).toBeLessThan(0.01);
      expect(peak(samples)).toBeCloseTo(0.45, 5);
    }
  });
});

describe("encodeWav", () => {
  it("writes 16-bit mono PCM that reads back as the same samples", () => {
    const samples = renderCeoCue("backToWork", 44_100);
    const bytes = encodeWav(samples, 44_100);
    const view = new DataView(bytes.buffer);
    const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
    expect({
      riff: tag(0),
      riffBytes: view.getUint32(4, true),
      wave: tag(8),
      fmt: tag(12),
      fmtBytes: view.getUint32(16, true),
      format: view.getUint16(20, true),
      channels: view.getUint16(22, true),
      sampleRate: view.getUint32(24, true),
      byteRate: view.getUint32(28, true),
      blockAlign: view.getUint16(32, true),
      bits: view.getUint16(34, true),
      data: tag(36),
      dataBytes: view.getUint32(40, true),
    }).toEqual({
      riff: "RIFF",
      riffBytes: bytes.length - 8,
      wave: "WAVE",
      fmt: "fmt ",
      fmtBytes: 16,
      format: 1,
      channels: 1,
      sampleRate: 44_100,
      byteRate: 88_200,
      blockAlign: 2,
      bits: 16,
      data: "data",
      dataBytes: samples.length * 2,
    });
    for (let index = 0; index < samples.length; index += 997) {
      expect(view.getInt16(44 + index * 2, true) / 32767).toBeCloseTo(samples[index]!, 4);
    }
  });
});
