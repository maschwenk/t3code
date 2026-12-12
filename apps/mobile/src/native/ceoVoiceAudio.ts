import { requireOptionalNativeModule } from "expo";

export interface CeoVoiceRoute {
  /** The output's name, such as "AirPods Pro" or "Speaker". */
  readonly output: string;
  /** AVAudioSession's port type, such as "BluetoothHFP" or "Speaker". */
  readonly outputType: string;
  readonly input: string;
  readonly headphones: boolean;
}

interface CeoVoiceAudioEvents {
  /**
   * 40 ms of microphone audio: base64 16-bit mono PCM at 24 kHz; level is its RMS. `heardCue`:
   * a blip of the working sound, or its echo, may be in it.
   */
  readonly onMic: {
    readonly pcm: string;
    readonly level: number;
    readonly durationMs: number;
    readonly heardCue: boolean;
  };
  /** The player started playing speech, or its queue ran dry. */
  readonly onPlayback: { readonly playing: boolean };
  /** A headset press or the lock screen's play button. */
  readonly onRemoteCommand: { readonly command: "togglePlayPause" | "play" | "pause" };
  /**
   * A call, Siri or another app took the audio, or it came back. `echoCancellation`: false only
   * when it came back with the microphone open and no echo cancellation.
   */
  readonly onInterruption: { readonly interrupted: boolean; readonly echoCancellation: boolean };
  readonly onRoute: CeoVoiceRoute;
  readonly onError: { readonly message: string };
}

export interface CeoVoiceAudioModule {
  requestPermission(): Promise<boolean>;
  /**
   * Takes the audio session: voice chat with the microphone while `capture`, else plain playback
   * that never opens it. `voiceProcessing` is false when echo cancellation is not running.
   */
  start(options: {
    readonly capture: boolean;
    readonly title: string;
  }): Promise<{ readonly voiceProcessing: boolean; readonly route: CeoVoiceRoute }>;
  /** Stops; `deactivate` gives the audio session back (false once something else took it). */
  stop(options: { readonly deactivate: boolean }): Promise<void>;
  enqueue(pcm: string): void;
  clear(): void;
  setWorkingCue(on: boolean): void;
  /**
   * Opens (talk) or closes (read-aloud) the microphone, switching the audio session; resolves
   * false only when the microphone is now open without echo cancellation. While paused, the
   * switch waits for the audio to come back, and `onInterruption` reports echo cancellation then.
   */
  setCapture(on: boolean): Promise<boolean>;
  /** Takes the audio back after a call or another app paused voice; `onInterruption` follows. */
  resume(): Promise<void>;
  addListener<K extends keyof CeoVoiceAudioEvents>(
    event: K,
    listener: (event: CeoVoiceAudioEvents[K]) => void,
  ): { remove(): void };
}

const native = requireOptionalNativeModule<Partial<CeoVoiceAudioModule>>("T3CeoVoice");
const isComplete = (module: Partial<CeoVoiceAudioModule> | null): module is CeoVoiceAudioModule =>
  typeof module?.start === "function" &&
  typeof module.enqueue === "function" &&
  typeof module.resume === "function";

/** Null on Android and on app builds from before CEO mode voice. */
export const ceoVoiceAudio = isComplete(native) ? native : null;
