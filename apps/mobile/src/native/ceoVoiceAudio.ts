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
  /** A call or Siri took the audio, or gave it back. */
  readonly onInterruption: { readonly interrupted: boolean };
  readonly onRoute: CeoVoiceRoute;
  readonly onError: { readonly message: string };
}

export interface CeoVoiceAudioModule {
  requestPermission(): Promise<boolean>;
  /** Takes the audio session for voice chat; `voiceProcessing` is false when echo cancellation failed. */
  start(options: {
    readonly capture: boolean;
    readonly title: string;
  }): Promise<{ readonly voiceProcessing: boolean; readonly route: CeoVoiceRoute }>;
  /** Stops and gives the audio session back. */
  stop(): Promise<void>;
  enqueue(pcm: string): void;
  clear(): void;
  setWorkingCue(on: boolean): void;
  setCapture(on: boolean): void;
  addListener<K extends keyof CeoVoiceAudioEvents>(
    event: K,
    listener: (event: CeoVoiceAudioEvents[K]) => void,
  ): { remove(): void };
}

const native = requireOptionalNativeModule<Partial<CeoVoiceAudioModule>>("T3CeoVoice");
const isComplete = (module: Partial<CeoVoiceAudioModule> | null): module is CeoVoiceAudioModule =>
  typeof module?.start === "function" && typeof module.enqueue === "function";

/** Null on Android and on app builds from before CEO mode voice. */
export const ceoVoiceAudio = isComplete(native) ? native : null;
