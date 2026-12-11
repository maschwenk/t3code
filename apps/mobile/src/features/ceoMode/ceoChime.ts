import { type AudioPlayer, createAudioPlayer } from "expo-audio";
import * as Haptics from "expo-haptics";
import { AppState } from "react-native";

import { playInterfaceSound } from "../../lib/audioSession";

// A placeholder until CEO mode's own sounds, and the switch that mutes them, reach this screen.
const CHIME = require("../../../assets/sounds/ceo-chime.wav");
let chime: AudioPlayer | null = null;

/**
 * A card arrived on the empty line: a success tap and a short chime, only while the app is in
 * front. The chime is an interface sound, so the ring switch silences it and it never plays over
 * a recording or speech.
 */
export function playCeoChime(): void {
  if (AppState.currentState !== "active") return;
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  try {
    chime ??= createAudioPlayer(CHIME);
  } catch {
    return;
  }
  void playInterfaceSound(chime).catch(() => {});
}
