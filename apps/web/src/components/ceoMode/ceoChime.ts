import { getClientSettings } from "../../hooks/useSettings";
import {
  hasNotificationSound,
  playNotificationSound,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { ceoSoundsMuted } from "./motivators/ceoMotivatorAudio";

/** Lets the chime play later: browsers start audio only from a key press or a click. */
export function armCeoChime() {
  unlockNotificationAudio();
}

/**
 * Plays when a card arrives after the line was empty, unless CEO mode's sounds are muted on this
 * device or notification sounds are off.
 */
export function playCeoChime() {
  if (ceoSoundsMuted()) return;
  void playNotificationSound("completion", () =>
    hasNotificationSound(getClientSettings().notificationMode),
  );
}
