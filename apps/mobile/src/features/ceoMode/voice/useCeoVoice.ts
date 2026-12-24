import {
  type CeoVoiceSession,
  type CeoVoiceView,
  createCeoVoiceSession,
} from "@t3tools/client-runtime/ceo-voice";
import { createCeoVoiceTransport } from "@t3tools/client-runtime/ceo-voice-transport";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../../connection/runtime";
import {
  acquireAudioSession,
  endVoiceCall,
  isAudioSessionOwner,
  runVoiceCallTask,
} from "../../../lib/audioSession";
import { uuidv4 } from "../../../lib/uuid";
import { ceoVoiceAudio, type CeoVoiceRoute } from "../../../native/ceoVoiceAudio";
import { appAtomRegistry } from "../../../state/atom-registry";
import {
  CEO_VOICE_PAUSED_HANG_UP_MS,
  type CeoHeadsetCommand,
  ceoHeadsetAction,
} from "./ceoVoiceRules";

/** Why voice could not run on this phone, apart from the server's own answer. */
export type CeoVoiceProblem =
  /** A dictation holds the audio, or took it. */
  | { readonly kind: "busy" }
  | { readonly kind: "permission" }
  | { readonly kind: "audio"; readonly message: string }
  /** The voice stream ended for good: the machine stayed out of reach, or the session is over. */
  | { readonly kind: "ended"; readonly message: string | null };

export interface CeoVoice {
  readonly session: CeoVoiceSession | null;
  readonly view: CeoVoiceView | null;
  readonly route: CeoVoiceRoute | null;
  /** False when the microphone is open without echo cancellation: speech can sound like the user. */
  readonly echoCancellation: boolean;
  /** A call or another app took the audio and hasn't given it back; `resume` takes it back. */
  readonly paused: boolean;
  /** Stops the call until `retry`, or until the user switches between read-aloud and talk. */
  readonly problem: CeoVoiceProblem | null;
  readonly retry: () => void;
  readonly resume: () => void;
  /** Wakes a sleeping voice; not while paused, when the phone couldn't hear it. */
  readonly wake: () => void;
}

/** The running call's way back into the audio-session queue, and its way to stop for good. */
interface CallControls {
  readonly run: <T>(task: () => Promise<T>) => Promise<T | null>;
  readonly fail: (problem: CeoVoiceProblem) => void;
  /** Whether the native microphone is open, or queued to open, as last asked. */
  readonly micOpen: () => boolean;
  readonly setMicOpen: (open: boolean) => void;
}

interface CallState {
  readonly session: CeoVoiceSession | null;
  readonly controls: CallControls | null;
  readonly route: CeoVoiceRoute | null;
  readonly echoCancellation: boolean;
  readonly paused: boolean;
}

const IDLE: CallState = {
  session: null,
  controls: null,
  route: null,
  echoCancellation: true,
  paused: false,
};

const noSubscribe = () => () => {};
const noView = () => null;

const audioProblem = (error: unknown): CeoVoiceProblem => ({
  kind: "audio",
  message: error instanceof Error ? error.message : String(error),
});

/**
 * CEO mode's voice on one machine while `active`; read-aloud, which never opens the mic, while
 * `muted`. It survives a locked screen, a dropped connection, and a call (the stream hangs up
 * during a long one). Native starts, switches and stops run in the app's audio-session queue, so
 * no exit or dictation leaves the mic open.
 */
export function useCeoVoice(options: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
  readonly muted: boolean;
  /** CEO mode's sounds are muted on this phone: the working sound stays off, its tap does not. */
  readonly soundsMuted: boolean;
  /** What the lock screen shows. */
  readonly title: string;
  /** A headset press or the lock screen asked to mute (true) or unmute the microphone. */
  readonly onMuteChange: (muted: boolean) => void;
}): CeoVoice {
  const { environmentId, active, muted, soundsMuted, title, onMuteChange } = options;
  const [call, setCall] = useState<CallState>(IDLE);
  const [failed, setFailed] = useState<{
    readonly problem: CeoVoiceProblem;
    readonly muted: boolean;
  } | null>(null);
  // Leaving voice, or switching between read-aloud and talk, tries again.
  if (failed !== null && (!active || failed.muted !== muted)) setFailed(null);
  const problem = failed?.problem ?? null;
  const running = active && problem === null;
  const mutedNow = useEffectEvent(() => muted);
  // Read when the cue turns on, so muting mid-call needs no restart.
  const cueAllowed = useEffectEvent(() => !soundsMuted);
  const remoteCommand = useEffectEvent((command: CeoHeadsetCommand, session: CeoVoiceSession) => {
    const action = ceoHeadsetAction(command, {
      asleep: session.getView().phase === "asleep",
      muted,
      paused: call.paused,
    });
    if (action === "wake") session.wake();
    else if (action === "mute") onMuteChange(true);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts and stops the native voice call and its stream with the screen
  useEffect(() => {
    const audio = ceoVoiceAudio;
    if (!running || audio === null) return;
    let disposed = false;
    let session: CeoVoiceSession | null = null;
    let unsubscribe: (() => void) | null = null;
    let interrupted = false;
    // Closed after a long pause, until the audio comes back.
    let hungUp = false;
    let hangUpTimer: ReturnType<typeof setTimeout> | null = null;
    const listeners: Array<{ remove(): void }> = [];
    let token: ReturnType<typeof acquireAudioSession> | null = null;
    const cancelHangUp = () => {
      if (hangUpTimer !== null) clearTimeout(hangUpTimer);
      hangUpTimer = null;
    };
    const closeSession = () => {
      unsubscribe?.();
      unsubscribe = null;
      session?.close();
    };
    const stopEverything = () => {
      cancelHangUp();
      closeSession();
      for (const listener of listeners) listener.remove();
      listeners.length = 0;
      if (token !== null) {
        void endVoiceCall(token, (deactivate) => audio.stop({ deactivate })).catch(() => {});
      }
    };
    const fail = (next: CeoVoiceProblem) => {
      if (disposed) return;
      disposed = true;
      stopEverything();
      setFailed({ problem: next, muted: mutedNow() });
    };
    token = acquireAudioSession("voice", () => fail({ kind: "busy" }));
    const owned = token;
    let micOpen = false;
    const controls: CallControls = {
      run: (task) => runVoiceCallTask(owned, task),
      fail,
      micOpen: () => micOpen,
      setMicOpen: (open) => {
        micOpen = open;
      },
    };
    const openSession = (talking: boolean) => {
      const created = createCeoVoiceSession({
        transport: createCeoVoiceTransport({
          runtime: connectionAtomRuntime,
          registry: appAtomRegistry,
          environmentId,
        }),
        audio: {
          play: (pcm) => audio.enqueue(pcm),
          clear: () => audio.clear(),
          setWorkingCue: (on) => audio.setWorkingCue(on && cueAllowed()),
        },
        mode: talking ? "talk" : "read",
        source: "mobile",
        makeSessionId: () => `voice-${uuidv4()}`,
      });
      session = created;
      unsubscribe = created.subscribe(() => {
        const view = created.getView();
        // Over for good without a fall back to text: the phone's audio stops too, and Try again shows.
        if (view.phase === "ended" && !view.textFallback) {
          fail({ kind: "ended", message: view.failure?.message ?? null });
        }
      });
      return created;
    };
    // The server would stay awake and billing for a minute, and wake for every new card, speaking
    // to a phone that drops the sound.
    const hangUpLater = () => {
      if (hangUpTimer !== null || hungUp || session === null) return;
      hangUpTimer = setTimeout(() => {
        hangUpTimer = null;
        if (disposed || !interrupted) return;
        hungUp = true;
        closeSession();
      }, CEO_VOICE_PAUSED_HANG_UP_MS);
    };
    // Listening before the start, so nothing the engine says while starting is missed.
    listeners.push(
      audio.addListener("onMic", (chunk) => session?.micAudio(chunk)),
      audio.addListener("onPlayback", ({ playing }) => session?.playbackChanged(playing)),
      audio.addListener("onRemoteCommand", ({ command }) => {
        if (session !== null) remoteCommand(command, session);
      }),
      audio.addListener("onInterruption", ({ interrupted: next, echoCancellation }) => {
        if (disposed) return;
        interrupted = next;
        if (next) {
          session?.audioInterrupted(true);
          hangUpLater();
          setCall((current) => ({ ...current, paused: true }));
          return;
        }
        cancelHangUp();
        if (hungUp) {
          hungUp = false;
          // A fresh stream; talk only once the microphone is open again.
          const created = openSession(micOpen && !mutedNow());
          setCall((current) => ({ ...current, session: created, paused: false, echoCancellation }));
          return;
        }
        session?.audioInterrupted(false);
        setCall((current) => ({ ...current, paused: false, echoCancellation }));
      }),
      audio.addListener("onRoute", (route) => {
        if (!disposed) setCall((current) => ({ ...current, route }));
      }),
      audio.addListener("onError", ({ message }) => fail({ kind: "audio", message })),
    );
    const start = async () => {
      // Settles first, so no state changes inside the effect itself.
      await Promise.resolve();
      if (disposed) return;
      if (!isAudioSessionOwner(owned)) return fail({ kind: "busy" });
      const talk = !mutedNow();
      // Read-aloud never asks for the microphone.
      if (talk && !(await audio.requestPermission())) return fail({ kind: "permission" });
      if (disposed) return;
      const started = await runVoiceCallTask(owned, () => audio.start({ capture: talk, title }));
      // Leaving while it started queued the stop behind the start, so the engine stops.
      if (disposed) return;
      if (started === null) return fail({ kind: "busy" });
      micOpen = talk;
      // Muted meanwhile: the session starts in read-aloud, and the effect below closes the mic.
      const created = openSession(talk && !mutedNow());
      if (interrupted) {
        created.audioInterrupted(true);
        hangUpLater();
      }
      setCall({
        session: created,
        controls,
        route: started.route,
        echoCancellation: started.voiceProcessing || !talk,
        paused: interrupted,
      });
    };
    start().catch((error: unknown) => fail(audioProblem(error)));
    return () => {
      if (!disposed) {
        disposed = true;
        stopEverything();
      }
      setCall(IDLE);
    };
  }, [running, environmentId, title]);

  const { session, controls, paused } = call;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens or closes the phone's microphone, and tells the server, when read-aloud turns into talk and back
  useEffect(() => {
    const audio = ceoVoiceAudio;
    if (session === null || controls === null || audio === null) return;
    let cancelled = false;
    const failUnlessCancelled = (error: unknown) => {
      if (!cancelled) controls.fail(audioProblem(error));
    };
    if (muted) {
      // The server ignores the microphone at once; closing it switches the audio session.
      session.mute();
      if (controls.micOpen()) {
        controls.setMicOpen(false);
        controls
          .run(() => audio.setCapture(false))
          .then(() => {
            if (!cancelled) setCall((current) => ({ ...current, echoCancellation: true }));
          }, failUnlessCancelled);
      }
    } else if (!paused) {
      // Paused, Talk waits for the audio: unmuting would wake the server for a phone that can't hear.
      if (controls.micOpen()) {
        session.unmute();
      } else {
        const unmute = async () => {
          if (!(await audio.requestPermission())) {
            if (!cancelled) controls.fail({ kind: "permission" });
            return;
          }
          if (cancelled) return;
          controls.setMicOpen(true);
          const echoCancellation = await controls.run(() => audio.setCapture(true));
          if (cancelled || echoCancellation === null) return;
          session.unmute();
          setCall((current) => ({ ...current, echoCancellation }));
        };
        unmute().catch(failUnlessCancelled);
      }
    }
    return () => {
      cancelled = true;
    };
  }, [session, controls, muted, paused]);

  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.getView ?? noView);
  return {
    session,
    view,
    route: call.route,
    echoCancellation: call.echoCancellation,
    paused,
    problem,
    retry: () => setFailed(null),
    resume: () => {
      const audio = ceoVoiceAudio;
      if (controls === null || audio === null) return;
      controls
        .run(() => audio.resume())
        .catch((error: unknown) => controls.fail(audioProblem(error)));
    },
    wake: () => {
      if (!paused) session?.wake();
    },
  };
}
