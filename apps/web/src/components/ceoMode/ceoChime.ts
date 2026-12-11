import { playNotificationSound, unlockNotificationAudio } from "../../threadNotifications";

/** Lets the chime play later: browsers start audio only from a key press or a click. */
export function armCeoChime() {
  unlockNotificationAudio();
}

/** Plays when a card arrives after the line was empty. A stand-in until CEO mode has its own sounds. */
export function playCeoChime() {
  void playNotificationSound("completion", () => true);
}
