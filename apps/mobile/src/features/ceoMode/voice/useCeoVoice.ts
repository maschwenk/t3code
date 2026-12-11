import {
  type CeoVoiceSession,
  type CeoVoiceView,
  createCeoVoiceSession,
} from "@t3tools/client-runtime/ceo-voice";
import { createCeoVoiceTransport } from "@t3tools/client-runtime/ceo-voice-transport";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../../connection/runtime";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../../lib/audioSession";
import { uuidv4 } from "../../../lib/uuid";
import { ceoVoiceAudio, type CeoVoiceRoute } from "../../../native/ceoVoiceAudio";
import { appAtomRegistry } from "../../../state/atom-registry";

/** Why voice could not run on this phone, apart from the server's own answer. */
export type CeoVoiceProblem =
  /** A dictation holds the audio, or took it. */
  | { readonly kind: "busy" }
  | { readonly kind: "permission" }
  | { readonly kind: "audio"; readonly message: string };

export interface CeoVoice {
  readonly session: CeoVoiceSession | null;
  readonly view: CeoVoiceView | null;
  readonly route: CeoVoiceRoute | null;
  /** False when the phone's echo cancellation could not start: speech can sound like the user. */
  readonly echoCancellation: boolean;
  /** Stops the call until `retry`. */
  readonly problem: CeoVoiceProblem | null;
  readonly retry: () => void;
}

interface CallState {
  readonly session: CeoVoiceSession | null;
  readonly route: CeoVoiceRoute | null;
  readonly echoCancellation: boolean;
}

const IDLE: CallState = { session: null, route: null, echoCancellation: true };

const noSubscribe = () => () => {};
const noView = () => null;

/**
 * CEO mode's voice on one machine while `active`, muted (read-aloud) while `muted`. It holds the
 * app's audio session as a voice call and keeps running with the screen locked. Closing the
 * screen or leaving voice closes the stream, which ends the voice session and its billing.
 */
export function useCeoVoice(options: {
  readonly environmentId: EnvironmentId;
  readonly active: boolean;
  readonly muted: boolean;
  /** CEO mode's sounds are muted on this phone: the working sound stays off, its tap does not. */
  readonly soundsMuted: boolean;
  /** What the lock screen shows. */
  readonly title: string;
}): CeoVoice {
  const { environmentId, active, muted, soundsMuted, title } = options;
  const [call, setCall] = useState<CallState>(IDLE);
  const [problem, setProblem] = useState<CeoVoiceProblem | null>(null);
  // Leaving voice forgets the problem, so coming back tries again.
  if (!active && problem !== null) setProblem(null);
  const running = active && problem === null;
  // Later changes go through mute and unmute, without restarting the call.
  const mutedAtStart = useEffectEvent(() => muted);
  // Read when the cue turns on, so muting mid-call needs no restart.
  const cueAllowed = useEffectEvent(() => !soundsMuted);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts and stops the native voice call and its stream with the screen
  useEffect(() => {
    const audio = ceoVoiceAudio;
    if (!running || audio === null) return;
    const startMuted = mutedAtStart();
    let disposed = false;
    let session: CeoVoiceSession | null = null;
    const listeners: Array<{ remove(): void }> = [];
    let token: ReturnType<typeof acquireAudioSession> | null = null;
    const stopEverything = () => {
      session?.close();
      for (const listener of listeners) listener.remove();
      listeners.length = 0;
      const held = token;
      void audio
        .stop()
        .catch(() => {})
        .finally(() => {
          if (held !== null) void releaseAudioSession(held).catch(() => {});
        });
    };
    const fail = (next: CeoVoiceProblem) => {
      if (disposed) return;
      disposed = true;
      stopEverything();
      setProblem(next);
    };
    token = acquireAudioSession("voice", () => fail({ kind: "busy" }));
    const owned = token;
    const start = async () => {
      // Settles first, so no state changes inside the effect itself.
      await Promise.resolve();
      if (!isAudioSessionOwner(owned)) return fail({ kind: "busy" });
      if (!(await audio.requestPermission())) return fail({ kind: "permission" });
      if (disposed) return;
      if (!(await activateAudioSession(owned))) return fail({ kind: "busy" });
      const started = await audio.start({ capture: !startMuted, title });
      if (disposed) return;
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
        mode: startMuted ? "read" : "talk",
        source: "mobile",
        makeSessionId: () => `voice-${uuidv4()}`,
      });
      session = created;
      listeners.push(
        audio.addListener("onMic", (chunk) => created.micAudio(chunk)),
        audio.addListener("onPlayback", ({ playing }) => created.playbackChanged(playing)),
        // A headset press or the lock screen's play button wakes a sleeping voice.
        audio.addListener("onRemoteCommand", () => created.wake()),
        audio.addListener("onInterruption", ({ interrupted }) =>
          created.audioInterrupted(interrupted),
        ),
        audio.addListener("onRoute", (route) => setCall((current) => ({ ...current, route }))),
        audio.addListener("onError", ({ message }) => fail({ kind: "audio", message })),
      );
      setCall({
        session: created,
        route: started.route,
        echoCancellation: started.voiceProcessing,
      });
    };
    start().catch((error: unknown) =>
      fail({ kind: "audio", message: error instanceof Error ? error.message : String(error) }),
    );
    return () => {
      if (!disposed) {
        disposed = true;
        stopEverything();
      }
      setCall(IDLE);
    };
  }, [running, environmentId, title]);

  const session = call.session;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server and the microphone when read-aloud turns into talk and back
  useEffect(() => {
    if (session === null) return;
    if (muted) session.mute();
    else session.unmute();
    ceoVoiceAudio?.setCapture(!muted);
  }, [session, muted]);

  const view = useSyncExternalStore(session?.subscribe ?? noSubscribe, session?.getView ?? noView);
  return {
    session,
    view,
    route: call.route,
    echoCancellation: call.echoCancellation,
    problem,
    retry: () => setProblem(null),
  };
}
