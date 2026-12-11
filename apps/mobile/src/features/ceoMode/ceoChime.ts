import { createAudioPlayer } from "expo-audio";
import * as Haptics from "expo-haptics";

import {
  acquireAudioSession,
  activateAudioSession,
  disposeAudioPlayer,
  isAudioSessionHeld,
  releaseAudioSession,
} from "../../lib/audioSession";

// A placeholder until the motivators lane brings CEO mode's own sounds.
const CHIME = require("../../../assets/sounds/ceo-chime.wav");
// Longer than the chime, so a playback that never reports its end still frees the session.
const RELEASE_AFTER_MS = 2_000;

/** A card arrived on the empty line. Silent while a recording or other audio holds the session. */
export function playCeoChime(): void {
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  if (isAudioSessionHeld()) return;
  const token = acquireAudioSession("speech");
  void activateAudioSession(token).then((active) => {
    if (!active) {
      void releaseAudioSession(token).catch(() => {});
      return;
    }
    const player = createAudioPlayer(CHIME);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      subscription.remove();
      clearTimeout(fallback);
      void releaseAudioSession(token)
        .catch(() => {})
        .finally(() => disposeAudioPlayer(player));
    };
    const subscription = player.addListener("playbackStatusUpdate", (status) => {
      if (status.didJustFinish) release();
    });
    const fallback = setTimeout(release, RELEASE_AFTER_MS);
    player.play();
  });
}
