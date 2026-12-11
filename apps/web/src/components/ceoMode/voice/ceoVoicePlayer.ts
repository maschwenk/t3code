// @effect-diagnostics globalTimers:off - Web Audio scheduling, outside an Effect runtime.
import { base64Pcm16ToFloat32, CEO_VOICE_RATE } from "./ceoVoicePcm";

/** How far ahead of now the first chunk after a pause starts, so it never starts late and clicks. */
const START_LEAD_S = 0.05;
/** The working sound: one soft, short tone every this many seconds, two pitches taking turns. */
const CUE_EVERY_S = 1.1;
const CUE_TONES_HZ = [392, 330] as const;
const CUE_PEAK_GAIN = 0.045;
const CUE_LENGTH_S = 0.35;
/** Tones are scheduled this far ahead, topped up by a timer. */
const CUE_SCHEDULE_AHEAD_S = 2.5;

export interface CeoVoicePlayer {
  /** Queues base64 PCM16 at 24 kHz right after what is already queued, without a gap. */
  readonly play: (pcm: string) => void;
  /** Stops what is playing now and drops everything queued. */
  readonly clear: () => void;
  /** A soft non-verbal pulse while Claude works and nothing is playing. Never words. */
  readonly setWorkingCue: (on: boolean) => void;
  /** Browsers start audio only after a key press or click; call this from one. */
  readonly unlock: () => void;
  readonly close: () => void;
}

/**
 * Plays CEO mode's voice in the browser: chunks are scheduled back to back on the audio clock, so
 * they play gaplessly however they arrive, and `clear` silences them at once (barge-in).
 * `onPlayingChange(true)` fires when audio starts after silence, `false` when the queue runs dry.
 */
export function createCeoVoicePlayer(options: {
  readonly context: BaseAudioContext;
  readonly onPlayingChange: (playing: boolean) => void;
  /** Read each time the working sound would start. */
  readonly cueMuted: () => boolean;
}): CeoVoicePlayer {
  const { context } = options;
  const output = context.createGain();
  output.connect(context.destination);
  const sources = new Set<AudioBufferSourceNode>();
  let nextStart = 0;
  let playing = false;
  let closed = false;

  const setPlaying = (next: boolean) => {
    if (next === playing) return;
    playing = next;
    options.onPlayingChange(next);
  };

  let cue: {
    readonly tones: Set<OscillatorNode>;
    next: number;
    count: number;
    timer: ReturnType<typeof setInterval> | null;
  } | null = null;

  const scheduleCueTones = () => {
    if (cue === null) return;
    while (cue.next < context.currentTime + CUE_SCHEDULE_AHEAD_S) {
      const at = cue.next;
      const tone = context.createOscillator();
      tone.type = "sine";
      tone.frequency.value = CUE_TONES_HZ[cue.count % CUE_TONES_HZ.length]!;
      const envelope = context.createGain();
      envelope.gain.setValueAtTime(0, at);
      envelope.gain.linearRampToValueAtTime(CUE_PEAK_GAIN, at + 0.02);
      envelope.gain.exponentialRampToValueAtTime(0.0001, at + CUE_LENGTH_S);
      tone.connect(envelope).connect(output);
      const tones = cue.tones;
      tones.add(tone);
      tone.addEventListener("ended", () => tones.delete(tone), { once: true });
      tone.start(at);
      tone.stop(at + CUE_LENGTH_S + 0.02);
      cue.next += CUE_EVERY_S;
      cue.count += 1;
    }
  };

  const stopCue = () => {
    if (cue === null) return;
    if (cue.timer !== null) clearInterval(cue.timer);
    for (const tone of cue.tones) tone.stop();
    cue = null;
  };

  return {
    play: (pcm) => {
      if (closed) return;
      const samples = base64Pcm16ToFloat32(pcm);
      if (samples.length === 0) return;
      // Speech replaces the working sound at once.
      stopCue();
      const buffer = context.createBuffer(1, samples.length, CEO_VOICE_RATE);
      buffer.copyToChannel(samples, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(output);
      const start = Math.max(context.currentTime + START_LEAD_S, nextStart);
      nextStart = start + buffer.duration;
      sources.add(source);
      source.addEventListener(
        "ended",
        () => {
          if (!sources.delete(source)) return;
          if (sources.size === 0) setPlaying(false);
        },
        { once: true },
      );
      source.start(start);
      setPlaying(true);
    },
    clear: () => {
      const stopping = [...sources];
      sources.clear();
      nextStart = 0;
      for (const source of stopping) source.stop();
      setPlaying(false);
    },
    setWorkingCue: (on) => {
      if (!on || closed || playing || options.cueMuted()) {
        stopCue();
        return;
      }
      if (cue !== null) return;
      cue = { tones: new Set(), next: context.currentTime + START_LEAD_S, count: 0, timer: null };
      scheduleCueTones();
      cue.timer = setInterval(scheduleCueTones, 1_000);
    },
    unlock: () => {
      if (context instanceof AudioContext && context.state === "suspended") {
        void context.resume().catch(() => {});
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      stopCue();
      const stopping = [...sources];
      sources.clear();
      for (const source of stopping) source.stop();
      setPlaying(false);
      output.disconnect();
    },
  };
}
