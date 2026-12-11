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
  /**
   * Queues base64 PCM16 at 24 kHz right after what is already queued, without a gap. False when
   * the speakers are suspended, so the audio was dropped.
   */
  readonly play: (pcm: string) => boolean;
  /** Stops what is playing now and drops everything queued; returns the ms that never played. */
  readonly clear: () => number;
  /** A soft non-verbal pulse while Claude works and nothing is playing. Never words. */
  readonly setWorkingCue: (on: boolean) => void;
  /** Browsers start audio only after a key press or click; call this from one. */
  readonly unlock: () => void;
  readonly close: () => void;
}

/**
 * Plays CEO mode's voice in the browser: chunks play back to back on the audio clock however they
 * arrive, and `clear` silences them at once (barge-in). A suspended output (no gesture yet, the
 * display slept) would never finish what it holds, so it holds nothing and never counts as playing.
 */
export function createCeoVoicePlayer(options: {
  readonly context: BaseAudioContext;
  /** True when audio starts after silence; false when the queue runs dry or is dropped. */
  readonly onPlayingChange: (playing: boolean) => void;
  /** What the player dropped by itself because the output suspended. */
  readonly onDropped?: (unplayedMs: number) => void;
  /** Read each time the working sound would start. */
  readonly cueMuted: () => boolean;
}): CeoVoicePlayer {
  const { context } = options;
  // An offline context renders on demand: its "suspended" means not rendered yet, not silent.
  const realtime = typeof AudioContext !== "undefined" && context instanceof AudioContext;
  const audible = () => !realtime || context.state === "running";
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

  const clear = () => {
    const unplayedMs =
      sources.size === 0 ? 0 : Math.max(0, nextStart - context.currentTime) * 1_000;
    const stopping = [...sources];
    sources.clear();
    nextStart = 0;
    for (const source of stopping) source.stop();
    setPlaying(false);
    return unplayedMs;
  };

  const onStateChange = () => {
    if (closed || audible()) return;
    stopCue();
    const unplayedMs = clear();
    if (unplayedMs > 0) options.onDropped?.(unplayedMs);
  };
  if (realtime) context.addEventListener("statechange", onStateChange);

  return {
    play: (pcm) => {
      if (closed) return false;
      const samples = base64Pcm16ToFloat32(pcm);
      if (samples.length === 0) return true;
      if (!audible()) return false;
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
      return true;
    },
    clear,
    setWorkingCue: (on) => {
      if (!on || closed || playing || !audible() || options.cueMuted()) {
        stopCue();
        return;
      }
      if (cue !== null) return;
      cue = { tones: new Set(), next: context.currentTime + START_LEAD_S, count: 0, timer: null };
      scheduleCueTones();
      cue.timer = setInterval(scheduleCueTones, 1_000);
    },
    unlock: () => {
      if (realtime && context.state !== "running" && context.state !== "closed") {
        void context.resume().catch(() => {});
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      if (realtime) context.removeEventListener("statechange", onStateChange);
      stopCue();
      clear();
      output.disconnect();
    },
  };
}
