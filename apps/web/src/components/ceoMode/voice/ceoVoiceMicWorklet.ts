import { PcmResampler } from "../../../speech/pcmResampler";
import { CEO_VOICE_CHUNK_SAMPLES, CEO_VOICE_RATE, encodePcm16Chunk } from "./ceoVoicePcm";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

/**
 * CEO mode's mic: mono, resampled to 24 kHz, posted as 40 ms chunks of 16-bit PCM with their RMS
 * on the 16-bit scale. Chunks leave as the audio arrives, so they are paced in real time.
 */
class CeoVoiceMicProcessor extends AudioWorkletProcessor {
  private readonly resampler = new PcmResampler(sampleRate, CEO_VOICE_RATE);
  private readonly chunk = new Float32Array(CEO_VOICE_CHUNK_SAMPLES);
  private length = 0;

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0];
    if (!channels?.[0]) return true;
    const mono = new Float32Array(channels[0].length);
    for (const channel of channels)
      for (let i = 0; i < mono.length; i++) mono[i]! += channel[i]! / channels.length;
    for (const sample of this.resampler.push(mono)) {
      this.chunk[this.length++] = sample;
      if (this.length === this.chunk.length) {
        const encoded = encodePcm16Chunk(this.chunk);
        this.port.postMessage(encoded, [encoded.pcm.buffer]);
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor("t3-ceo-voice-mic", CeoVoiceMicProcessor);
