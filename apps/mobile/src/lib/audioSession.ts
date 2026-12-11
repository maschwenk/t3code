import { AudioModule, setAudioModeAsync, setIsAudioActiveAsync } from "expo-audio";

type AudioSessionToken = {
  readonly kind: "playback" | "recording" | "speech";
  readonly onCancel?: () => void;
  readonly onRelease?: () => void;
  released: boolean;
};

let owner: AudioSessionToken | null = null;
let pending = Promise.resolve();

// Native session calls are async. Finish an old activation before releasing it
// or configuring its successor, so it cannot reactivate a released session.
function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.then(
    () => {},
    () => {},
  );
  return result;
}

/**
 * Plays a short interface sound, mixed with other apps' audio and silenced by the ring switch.
 * Skipped while this app records, speaks or plays: a mode change would stop the recorder, and a
 * chime over speech or a voice call is noise.
 */
export function playInterfaceSound(player: {
  play(): void;
  seekTo(seconds: number): Promise<void>;
}) {
  return enqueue(async () => {
    if (owner && !owner.released) return;
    await setAudioModeAsync({
      allowsRecording: false,
      interruptionMode: "mixWithOthers",
      playsInSilentMode: false,
      shouldPlayInBackground: false,
    });
    await player.seekTo(0);
    player.play();
  });
}

export function pauseAudioPlayer(player: { pause(deactivateSession?: boolean): void }): void {
  // Expo Audio otherwise deactivates iOS's shared session 100 ms after pause,
  // even when a video or recorder has already taken ownership.
  if (owner && !owner.released) player.pause(false);
  else player.pause();
}

export function disposeAudioPlayer(player: {
  pause(deactivateSession?: boolean): void;
  release(): void;
}): void {
  void enqueue(async () => {
    try {
      pauseAudioPlayer(player);
    } finally {
      player.release();
    }
  }).catch(() => {});
}

export function acquireAudioSession(
  kind: AudioSessionToken["kind"],
  onCancel?: () => void,
  onRelease?: () => void,
) {
  const token: AudioSessionToken = { kind, onCancel, onRelease, released: false };
  if (kind !== "recording" && owner?.kind === "recording" && !owner.released) return token;
  const previous = owner;
  // Publish before cancelling the old player, including callbacks already queued by Expo.
  AudioModule.setAudioSessionOwner?.(true);
  owner = token;
  if (previous && !previous.released) previous.onCancel?.();
  return token;
}

export function isAudioSessionOwner(token: AudioSessionToken): boolean {
  return owner === token && !token.released;
}

export function activateAudioSession(
  token: AudioSessionToken,
  options: { readonly nativePlayback?: boolean; readonly allowBluetoothRecording?: boolean } = {},
): Promise<boolean> {
  return enqueue(async () => {
    if (!isAudioSessionOwner(token)) return false;
    // Video configures and activates its own native session, including moviePlayback on iOS.
    if (options.nativePlayback) return true;
    await setAudioModeAsync({
      allowsRecording: token.kind === "recording",
      ...(token.kind === "recording" && options.allowBluetoothRecording === false
        ? { allowBluetoothRecording: false }
        : {}),
      // Speech lowers music and podcasts rather than stopping them.
      interruptionMode: token.kind === "speech" ? "duckOthers" : "doNotMix",
      playsInSilentMode: true,
      // A reply read aloud keeps going with the screen locked. iOS already declares background
      // audio for picture in picture; Android would need expo-audio's foreground service.
      shouldPlayInBackground: token.kind === "speech" && process.env.EXPO_OS === "ios",
    });
    if (!isAudioSessionOwner(token)) return false;
    await setIsAudioActiveAsync(true);
    return isAudioSessionOwner(token);
  });
}

export function releaseAudioSession(token: AudioSessionToken): Promise<void> {
  token.released = true;
  return enqueue(async () => {
    if (owner !== token) return;
    try {
      if (token.kind === "recording") await setAudioModeAsync({ allowsRecording: false });
    } finally {
      if (owner === token) {
        if (token.kind === "recording") await setIsAudioActiveAsync(false);
        // Expo pause releases the native session without disabling its global playback gate.
        // Repeat it after any pending activation, even if playback never started.
        token.onRelease?.();
        if (owner === token) {
          AudioModule.setAudioSessionOwner?.(false);
          owner = null;
        }
      }
    }
  });
}

export function createAudioPlaybackSession(
  player: { play(): void; pause(deactivateSession?: boolean): void },
  nativePlayback = false,
  onRequestedChange?: (requested: boolean) => void,
) {
  let token: AudioSessionToken | null = null;
  const stopPlayer = () => {
    // useAudioPlayer/useVideoPlayer may have disposed the native ref during unmount.
    try {
      if (nativePlayback) player.pause();
      else pauseAudioPlayer(player);
    } catch {}
  };
  const pause = () => {
    const previous = token;
    token = null;
    onRequestedChange?.(false);
    stopPlayer();
    if (previous) void releaseAudioSession(previous).catch(() => {});
  };
  const acquire = () => {
    const next = acquireAudioSession("playback", pause, stopPlayer);
    if (!isAudioSessionOwner(next)) {
      stopPlayer();
      return null;
    }
    token = next;
    onRequestedChange?.(true);
    return next;
  };
  return {
    pause,
    get requested() {
      return token !== null;
    },
    async play(prepare?: () => Promise<void>) {
      const current = token ?? acquire();
      if (!current) return;
      try {
        await prepare?.();
        if (!(await activateAudioSession(current, { nativePlayback }))) return;
        if (token !== current || !isAudioSessionOwner(current)) return;
        player.play();
      } catch (error) {
        if (token === current) pause();
        throw error;
      }
    },
    // A stopped clock is also reported during buffering and seeks. Native
    // pause intent must call pause() separately from playingChange.
    playingChanged(playing: boolean) {
      if (playing && token === null) acquire();
    },
  };
}
