/**
 * Both ways: 16-bit little-endian mono PCM at 24 kHz (`CEO_VOICE_SAMPLE_RATE` in contracts). Kept
 * here as a literal so the mic worklet's bundle does not pull in the contracts package.
 */
export const CEO_VOICE_RATE = 24_000;
/** 40 ms per mic chunk: inside the protocol's 20 to 500 ms, and 25 sends a second at most. */
export const CEO_VOICE_CHUNK_MS = 40;
export const CEO_VOICE_CHUNK_SAMPLES = (CEO_VOICE_RATE * CEO_VOICE_CHUNK_MS) / 1_000;

export interface CeoVoicePcmChunk {
  /** Little-endian on every platform browsers run on. */
  readonly pcm: Int16Array<ArrayBuffer>;
  /** RMS on the 16-bit scale, as the server's speech detector measures it. */
  readonly level: number;
}

export function encodePcm16Chunk(samples: Float32Array): CeoVoicePcmChunk {
  const pcm = new Int16Array(samples.length);
  let energy = 0;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    const value = Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
    pcm[i] = value;
    energy += value * value;
  }
  return { pcm, level: samples.length === 0 ? 0 : Math.sqrt(energy / samples.length) };
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  // Spreading a whole chunk into fromCharCode can overflow the stack on long buffers.
  for (let i = 0; i < bytes.length; i += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  }
  return btoa(binary);
}

/** How long base64 PCM16 at 24 kHz plays, from its length alone. */
export function ceoPcm16DurationMs(pcm: string): number {
  const padding = pcm.endsWith("==") ? 2 : pcm.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((pcm.length * 3) / 4) - padding;
  return (Math.floor(bytes / 2) / CEO_VOICE_RATE) * 1_000;
}

/** Base64 PCM16 to samples in -1..1; a trailing odd byte is dropped. */
export function base64Pcm16ToFloat32(pcm: string): Float32Array<ArrayBuffer> {
  const binary = atob(pcm);
  const samples = new Float32Array(binary.length >> 1);
  for (let i = 0; i < samples.length; i++) {
    const low = binary.charCodeAt(i * 2);
    const high = binary.charCodeAt(i * 2 + 1);
    const value = (high << 8) | low;
    samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
  }
  return samples;
}
