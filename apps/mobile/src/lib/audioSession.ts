import { AudioModule, setAudioModeAsync, setIsAudioActiveAsync } from "expo-audio";

type AudioSessionToken = {
  /** `voice` is CEO mode's voice call, which configures the native session itself. */
  readonly kind: "playback" | "recording" | "speech" | "voice";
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

type InterfaceSound = {
  play(): void;
  pause(deactivateSession?: boolean): void;
  seekTo(seconds: number): Promise<void>;
};

// The last interface sound started; whoever takes the session next stops it.
let interfaceSound: InterfaceSound | null = null;

function stopInterfaceSound() {
  const sound = interfaceSound;
  interfaceSound = null;
  try {
    // Keeps the session up for its new owner, as pauseAudioPlayer does.
    sound?.pause(false);
  } catch {}
}

/**
 * Plays a short interface sound, mixed with other apps' audio and silenced by the ring switch.
 * Skipped while anything in this app holds the session, checked again after each native call: a
 * mode change would stop the recorder, and a chime over speech or a voice call is noise. A
 * recorder's release turns Expo's playback off, so the mixing mode is set and playback turned on.
 */
export function playInterfaceSound(player: InterfaceSound) {
  return enqueue(async () => {
    if (owner !== null) return;
    await setAudioModeAsync({
      allowsRecording: false,
      interruptionMode: "mixWithOthers",
      playsInSilentMode: false,
      shouldPlayInBackground: false,
    });
    if (owner !== null) return;
    await setIsAudioActiveAsync(true);
    if (owner !== null) return;
    await player.seekTo(0);
    if (owner !== null) return;
    interfaceSound = player;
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
  const held = owner !== null && !owner.released ? owner.kind : null;
  if (held === "recording" && kind !== "recording") return token;
  // Playback and speech never cut into a voice call; a dictation or a new call ends it.
  if (held === "voice" && kind !== "recording" && kind !== "voice") return token;
  const previous = owner;
  // Publish before cancelling the old player, including callbacks already queued by Expo.
  AudioModule.setAudioSessionOwner?.(true);
  owner = token;
  // A chime still ringing would play into the microphone or over speech.
  stopInterfaceSound();
  if (previous && !previous.released) previous.onCancel?.();
  return token;
}

export function isAudioSessionOwner(token: AudioSessionToken): boolean {
  return owner === token && !token.released;
}

export function activateAudioSession(
  token: AudioSessionToken,
  options: {
    readonly nativePlayback?: boolean;
    readonly allowBluetoothRecording?: boolean;
    readonly backgroundPlayback?: boolean;
    readonly mixWithOthers?: boolean;
  } = {},
): Promise<boolean> {
  return enqueue(async () => {
    if (!isAudioSessionOwner(token)) return false;
    // Video and CEO mode's voice configure and activate their own native sessions
    // (moviePlayback, and voice chat with echo cancellation).
    if (options.nativePlayback || token.kind === "voice") return true;
    await setAudioModeAsync({
      allowsRecording: token.kind === "recording",
      ...(token.kind === "recording" && options.allowBluetoothRecording === false
        ? { allowBluetoothRecording: false }
        : {}),
      // Speech lowers music and podcasts rather than stopping them.
      interruptionMode:
        token.kind === "speech"
          ? "duckOthers"
          : options.mixWithOthers
            ? "mixWithOthers"
            : "doNotMix",
      playsInSilentMode: true,
      // A reply read aloud keeps going with the screen locked. iOS already declares background
      // audio for picture in picture; Android would need expo-audio's foreground service.
      shouldPlayInBackground:
        options.backgroundPlayback ?? (token.kind === "speech" && process.env.EXPO_OS === "ios"),
    });
    if (!isAudioSessionOwner(token)) return false;
    await setIsAudioActiveAsync(true);
    return isAudioSessionOwner(token);
  });
}

/**
 * Runs a native change to CEO mode's voice call (starting it, opening or closing the microphone,
 * resuming) in the session queue, in order with every other session change, while `token` still
 * holds the session. Null once it lost it.
 */
export function runVoiceCallTask<T>(
  token: AudioSessionToken,
  task: () => Promise<T>,
): Promise<T | null> {
  return enqueue(async () => (isAudioSessionOwner(token) ? task() : null));
}

/**
 * Ends CEO mode's voice call in the session queue, after any start still running, and hands the
 * session back. The native stop deactivates the session only while nothing else took it: a
 * dictation that ended the call has activated its own by then.
 */
export function endVoiceCall(
  token: AudioSessionToken,
  stop: (deactivate: boolean) => Promise<void>,
): Promise<void> {
  token.released = true;
  return enqueue(async () => {
    try {
      await stop(owner === null || owner === token);
    } finally {
      if (owner === token) {
        token.onRelease?.();
        AudioModule.setAudioSessionOwner?.(false);
        owner = null;
      }
    }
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
  onRequestedChange?: (requested: boolean, reason?: "pause" | "focus-loss" | "stop") => void,
  backgroundPlayback = false,
  retainSessionOnPause = false,
) {
  let token: AudioSessionToken | null = null;
  const stopPlayer = () => {
    // useAudioPlayer/useVideoPlayer may have disposed the native ref during unmount.
    try {
      if (nativePlayback) player.pause();
      else pauseAudioPlayer(player);
    } catch {}
  };
  const pause = (reason: "pause" | "focus-loss" | "stop" = "pause") => {
    const previous = token;
    const retain = reason === "pause" && retainSessionOnPause;
    if (!retain) token = null;
    onRequestedChange?.(false, reason);
    stopPlayer();
    if (previous && !retain) void releaseAudioSession(previous).catch(() => {});
  };
  const acquire = () => {
    const next = acquireAudioSession("playback", () => pause("focus-loss"), stopPlayer);
    if (!isAudioSessionOwner(next)) {
      stopPlayer();
      return null;
    }
    token = next;
    onRequestedChange?.(true);
    return next;
  };
  return {
    pause: () => pause(),
    stop: () => pause("stop"),
    get requested() {
      return token !== null;
    },
    /** False when another owner refused playback; losing focus later pauses instead. */
    async play(prepare?: () => Promise<void>) {
      const current = token ?? acquire();
      if (!current) return false;
      try {
        await prepare?.();
        if (!(await activateAudioSession(current, { nativePlayback, backgroundPlayback })))
          return true;
        if (token !== current || !isAudioSessionOwner(current)) return true;
        player.play();
        return true;
      } catch (error) {
        if (token === current) pause("stop");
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
