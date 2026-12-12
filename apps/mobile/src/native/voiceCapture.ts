import { requireOptionalNativeModule } from "expo";
import type { RecorderState, RecordingStatus } from "expo-audio";

import type { NativeVoiceRecorder } from "../features/voice-input/lazyVoiceRecorder";

/** A recording on disk: 16 kHz mono 16-bit WAV, and its length. */
export type VoiceCaptureFile = { readonly uri: string; readonly durationMs: number };

/** Words Apple's recogniser heard so far in the recording at `uri`: display only. */
export type LiveWordsEvent = {
  readonly uri: string;
  readonly settled: string;
  readonly tentative: string;
};

type VoiceCaptureModule = {
  readonly VoiceCaptureRecorder?: new () => NativeVoiceRecorder<RecordingStatus, RecorderState>;
  readonly voiceCaptureDirectory?: string;
  finalizeVoiceCapture?(uri: string): Promise<VoiceCaptureFile>;
  addListener?(event: "onLiveWords", listener: (words: LiveWordsEvent) => void): { remove(): void };
};

const native = requireOptionalNativeModule<VoiceCaptureModule>("T3VoiceTranscription");

/**
 * iOS's native dictation recorder: writes the WAV to disk as it records, keeps recording in the
 * background and with the screen locked, and feeds Apple's live words. Null on Android and on
 * builds without it, where expo-audio records as before.
 */
export function createVoiceCaptureRecorder() {
  return native?.VoiceCaptureRecorder ? new native.VoiceCaptureRecorder() : null;
}

/** Whether recordings keep going when the app leaves the foreground. */
export const voiceCaptureContinuesInBackground = Boolean(native?.VoiceCaptureRecorder);

const directory = native?.voiceCaptureDirectory;
const finalize = native?.finalizeVoiceCapture?.bind(native);

/** For keeping recordings: where they are written, and making one a crash cut short whole. */
export const voiceCapture =
  directory && finalize
    ? {
        /** file:// URI of the folder every recording is written to, kept out of iCloud backup. */
        directory,
        /**
         * Rewrites the WAV header sizes from the file's real length (a crash or kill leaves them
         * stale) and returns its length. Safe on a file that closed normally; rejects for a file
         * outside `directory`.
         */
        finalize: (uri: string) => finalize(uri),
      }
    : null;

export function addLiveWordsListener(listener: (words: LiveWordsEvent) => void) {
  return native?.addListener?.("onLiveWords", listener) ?? null;
}
