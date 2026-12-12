import { AudioModule } from "expo-audio";
import { createVoiceCaptureRecorder } from "./voiceCapture";

/** The native PCM recorder where the build has it, else expo-audio's m4a recorder. */
export function createVoiceRecorder(
  options: ConstructorParameters<typeof AudioModule.AudioRecorder>[0],
) {
  return createVoiceCaptureRecorder() ?? new AudioModule.AudioRecorder(options);
}
