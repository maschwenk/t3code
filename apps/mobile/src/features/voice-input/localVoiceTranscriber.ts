import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "react-native";

import { whenLaunchSettled } from "../../lib/launchSettled";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import {
  getLocalVoiceTranscriber,
  type OnDeviceVoiceEngine,
} from "../../native/voiceTranscription";
import { mobilePreferencesAtom } from "../../state/preferences";

export const localVoiceTranscribers = Atom.family((engine: OnDeviceVoiceEngine) =>
  makePermissionStatusAtom<VoiceTranscriber | null | "checking">({
    label: `mobile:voice-input:transcriber:${engine}`,
    initial: "checking",
    // The Android probe binds Google's speech service, so it waits until the launch splash is gone.
    read: async () => {
      if (Platform.OS === "android") await whenLaunchSettled();
      return getLocalVoiceTranscriber(engine).catch(() => null);
    },
  }),
);

/**
 * "checking" until preferences load and the chosen engine's first availability probe settles;
 * re-probed on foreground. Waiting for preferences keeps a Parakeet choice from starting on Apple.
 */
export const localVoiceTranscriberAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return "checking";
  return get(localVoiceTranscribers(preferences.value.onDeviceVoiceEngine ?? "system"));
}).pipe(Atom.keepAlive);
