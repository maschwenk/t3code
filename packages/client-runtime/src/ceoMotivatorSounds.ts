/** CEO mode's two sounds, synthesized here so web and phone play the same ones with no audio files. */
export type CeoCue = "backToWork" | "newHigh";

interface Note {
  readonly atSeconds: number;
  readonly hz: number;
  readonly seconds: number;
  readonly gain: number;
  /** Slides up from this pitch over the first `GLIDE_SECONDS`, which makes the note sound launched. */
  readonly fromHz?: number;
  /** Adds a quieter copy this many hertz higher; the two beat slowly, so the note shimmers. */
  readonly shimmerHz?: number;
}

// Both sounds are in D major: back to work is a rising fifth, a new high the whole arpeggio.
const CUES: Record<CeoCue, ReadonlyArray<Note>> = {
  backToWork: [
    { atSeconds: 0, hz: 587.33, seconds: 0.16, gain: 0.55, fromHz: 493.88 },
    { atSeconds: 0.075, hz: 880, seconds: 0.34, gain: 0.65 },
  ],
  newHigh: [
    { atSeconds: 0, hz: 587.33, seconds: 0.26, gain: 0.45 },
    { atSeconds: 0.07, hz: 739.99, seconds: 0.26, gain: 0.45 },
    { atSeconds: 0.14, hz: 880, seconds: 0.3, gain: 0.5 },
    { atSeconds: 0.21, hz: 1174.66, seconds: 0.85, gain: 0.6, shimmerHz: 3 },
  ],
};

const PEAK = 0.45;
const GLIDE_SECONDS = 0.025;
const ATTACK_SECONDS = 0.004;
const RELEASE_SECONDS = 0.012;
// A soft mallet: each overtone as [pitch ratio, level, how many times faster than the note it fades].
const PARTIALS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 1, 1],
  [2, 0.22, 2.5],
  [3, 0.07, 4],
];

function addNote(samples: Float32Array, note: Note, hz: number, gain: number, rate: number): void {
  const start = Math.round(note.atSeconds * rate);
  const count = Math.min(samples.length - start, Math.round(note.seconds * rate));
  // Fades to about -50 dB by the note's end.
  const fade = 5.8 / note.seconds;
  const phases = PARTIALS.map(() => 0);
  for (let index = 0; index < count; index += 1) {
    const seconds = index / rate;
    const pitch =
      note.fromHz === undefined || seconds >= GLIDE_SECONDS
        ? hz
        : note.fromHz + (hz - note.fromHz) * (seconds / GLIDE_SECONDS);
    const edge = Math.min(1, seconds / ATTACK_SECONDS, (count - index) / (RELEASE_SECONDS * rate));
    let value = 0;
    for (let partial = 0; partial < PARTIALS.length; partial += 1) {
      const [ratio, level, speed] = PARTIALS[partial]!;
      phases[partial]! += (2 * Math.PI * pitch * ratio) / rate;
      value += Math.sin(phases[partial]!) * level * Math.exp(-seconds * fade * speed);
    }
    samples[start + index]! += value * gain * edge;
  }
}

/** The cue as mono samples between -1 and 1, silent at both ends so it never clicks. */
export function renderCeoCue(cue: CeoCue, sampleRate: number): Float32Array<ArrayBuffer> {
  const notes = CUES[cue];
  const seconds = Math.max(...notes.map((note) => note.atSeconds + note.seconds));
  const samples = new Float32Array(Math.ceil(seconds * sampleRate));
  for (const note of notes) {
    addNote(samples, note, note.hz, note.gain, sampleRate);
    if (note.shimmerHz !== undefined) {
      addNote(samples, note, note.hz + note.shimmerHz, note.gain / 2, sampleRate);
    }
  }
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  if (peak > 0) {
    for (let index = 0; index < samples.length; index += 1) {
      samples[index] = (samples[index]! * PEAK) / peak;
    }
  }
  return samples;
}

/** 16-bit mono PCM WAV, which every phone audio player reads. */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(44 + index * 2, Math.round(sample * 32767), true);
  }
  return bytes;
}
