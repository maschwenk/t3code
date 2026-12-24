import { CEO_VOICE_MAX_AUDIO_BYTES, CEO_VOICE_SAMPLE_RATE } from "@t3tools/contracts/ceoVoice";
import { expect, it, vi } from "vite-plus/test";

import {
  base64Pcm16ToFloat32,
  bytesToBase64,
  ceoPcm16DurationMs,
  CEO_VOICE_CHUNK_SAMPLES,
  CEO_VOICE_RATE,
  encodePcm16Chunk,
} from "./ceoVoicePcm";

it("speaks the server's audio format: 24 kHz, in chunks the server accepts", () => {
  expect(CEO_VOICE_RATE).toBe(CEO_VOICE_SAMPLE_RATE);
  // 40 ms of 16-bit samples, inside the protocol's 20 to 500 ms.
  expect(CEO_VOICE_CHUNK_SAMPLES * 2).toBe(1_920);
  expect(CEO_VOICE_CHUNK_SAMPLES * 2).toBeLessThan(CEO_VOICE_MAX_AUDIO_BYTES);
});

it("round-trips mic samples through PCM16 and base64, and measures the level the way the server does", () => {
  const samples = Float32Array.from([0, 0.5, -0.5, 1, -1, 2]);
  const chunk = encodePcm16Chunk(samples);
  expect([...chunk.pcm]).toEqual([0, 16_384, -16_384, 32_767, -32_768, 32_767]);
  const decoded = base64Pcm16ToFloat32(bytesToBase64(new Uint8Array(chunk.pcm.buffer)));
  expect([...decoded].map((value) => Math.round(value * 1_000) / 1_000)).toEqual([
    0, 0.5, -0.5, 1, -1, 1,
  ]);
  // RMS on the 16-bit scale: a full-scale square wave reads about 32,767; silence reads 0.
  expect(encodePcm16Chunk(Float32Array.from([1, -1, 1, -1])).level).toBeCloseTo(32_767.5, 0);
  expect(encodePcm16Chunk(new Float32Array(960)).level).toBe(0);
});

it("drops a trailing odd byte instead of reading past the audio", () => {
  const bytes = Uint8Array.from([0x00, 0x40, 0x7f]);
  expect([...base64Pcm16ToFloat32(bytesToBase64(bytes))]).toEqual([0.5]);
});

it("turns 48 kHz mic audio into 40 ms chunks of 24 kHz PCM16, as fast as it is captured", async () => {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = { postMessage: vi.fn<(data: unknown, transfer?: unknown) => void>() };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new () => Worklet;
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  await import("./ceoVoiceMicWorklet");
  const mic = new Processor();
  const quantum = 128;
  // One second of a steady tone at half scale, in the browser's 128-frame blocks, two channels.
  for (let start = 0; start < 48_000; start += quantum) {
    const block = Float32Array.from(
      { length: quantum },
      (_, i) => Math.sin((2 * Math.PI * 440 * (start + i)) / 48_000) * 0.5,
    );
    mic.process([[block, block]]);
  }
  const chunks = mic.port.postMessage.mock.calls.map(
    ([data]) => data as { pcm: Int16Array; level: number },
  );
  // 24,000 samples a second in 960-sample chunks; the filter's delay keeps the last one back.
  expect(chunks.length).toBeGreaterThanOrEqual(24);
  expect(chunks.length).toBeLessThanOrEqual(25);
  expect(chunks.every((chunk) => chunk.pcm.length === 960)).toBe(true);
  // A half-scale sine has an RMS of about 0.354 of full scale.
  const steady = chunks.at(-1)!;
  expect(steady.level / 32_768).toBeCloseTo(0.354, 1);
});

it("knows how long the voice's audio plays from its base64 length, without decoding it", () => {
  const halfSecond = bytesToBase64(new Uint8Array(new Int16Array(12_000).buffer));
  expect(ceoPcm16DurationMs(halfSecond)).toBe(500);
  // One sample and a stray odd byte: the odd byte plays nothing.
  expect(ceoPcm16DurationMs(bytesToBase64(new Uint8Array(3)))).toBeCloseTo(1 / 24, 6);
  expect(ceoPcm16DurationMs(bytesToBase64(new Uint8Array(2)))).toBeCloseTo(1 / 24, 6);
});
