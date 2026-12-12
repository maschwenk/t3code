import { type CeoCue, encodeWav, renderCeoCue } from "@t3tools/client-runtime/ceo-motivator-sounds";
import { type AudioPlayer, createAudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Haptics from "expo-haptics";

import { playInterfaceSound } from "../../../lib/audioSession";

const SAMPLE_RATE = 44_100;
const players = new Map<CeoCue, Promise<AudioPlayer>>();

async function loadCue(cue: CeoCue): Promise<AudioPlayer> {
  // Rendered once into the cache; bump the name when a sound changes so it renders again.
  const file = new File(Paths.cache, `ceo-mode-${cue}-1.wav`);
  if (!file.exists) await file.write(encodeWav(renderCeoCue(cue, SAMPLE_RATE), SAMPLE_RATE));
  return createAudioPlayer({ uri: file.uri });
}

/** The cue's haptic, and its sound unless this device muted CEO mode's sounds. */
export function playCeoFeedback(cue: CeoCue, muted: boolean): void {
  void (
    cue === "newHigh"
      ? Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      : Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
  ).catch(() => {});
  if (muted) return;
  let player = players.get(cue);
  if (player === undefined) {
    player = loadCue(cue);
    players.set(cue, player);
    void player.catch(() => players.delete(cue));
  }
  void player.then(playInterfaceSound).catch(() => {});
}
