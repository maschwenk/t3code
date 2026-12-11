/**
 * CEO mode's per-device sound switch, shared with the motivators' cues (same storage key), so
 * the working sound goes quiet with them.
 */
const MUTED_KEY = "t3code:ceo-mode:sounds-muted";

export function ceoSoundsMuted(): boolean {
  try {
    return window.localStorage.getItem(MUTED_KEY) === "1";
  } catch {
    return false;
  }
}
