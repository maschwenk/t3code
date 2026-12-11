// @effect-diagnostics globalTimers:off - Browser audio callbacks, outside an Effect runtime.
import {
  type CeoVoiceAction,
  type CeoVoiceSession,
  type CeoVoiceTransport,
  type CeoVoiceView,
  createCeoVoiceSession,
} from "@t3tools/client-runtime/ceo-voice";
import { createCeoVoiceTransport } from "@t3tools/client-runtime/ceo-voice-transport";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { randomUUID } from "../../../lib/utils";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { ceoSoundsMuted } from "../motivators/ceoMotivatorAudio";
import {
  type CeoVoiceHeard,
  type CeoVoiceUnheard,
  createCeoVoiceHeard,
  NOTHING_UNHEARD,
} from "./ceoVoiceHeard";
import { type CeoMicProblem, type CeoVoiceMic, openCeoVoiceMic } from "./ceoVoiceMic";
import { ceoPcm16DurationMs } from "./ceoVoicePcm";
import { type CeoVoicePlayer, createCeoVoicePlayer } from "./ceoVoicePlayer";

export interface CeoVoiceControls {
  /** Null while voice is off or paused. */
  readonly view: CeoVoiceView | null;
  /** Why the mic is off although voice wanted it, until it is turned on again or voice goes off. */
  readonly micProblem: CeoMicProblem | null;
  /** Voice stopped while the page was hidden; a gesture on the page brings it back. */
  readonly paused: boolean;
  /** Per assistant bubble, the text that never played because the user talked over it. */
  readonly unheard: CeoVoiceUnheard;
  readonly typed: (text: string) => void;
  /** A deliberate key press or click in CEO mode: starts audio, and resumes or wakes the voice. */
  readonly gesture: () => void;
  /** Opens a new voice session after one ended. */
  readonly retry: () => void;
}

interface CeoVoiceSnapshot {
  readonly session: CeoVoiceSession | null;
  readonly view: CeoVoiceView | null;
  readonly micProblem: CeoMicProblem | null;
  readonly unheard: CeoVoiceUnheard;
  readonly paused: boolean;
}

interface CeoVoiceLive {
  readonly session: CeoVoiceSession;
  readonly heard: CeoVoiceHeard;
  readonly player: CeoVoicePlayer;
}

/** What the page reads, outside React state: the open session and its view, the mic, the pause. */
function createCeoVoiceStore() {
  let snapshot: CeoVoiceSnapshot = {
    session: null,
    view: null,
    micProblem: null,
    unheard: NOTHING_UNHEARD,
    paused: false,
  };
  let live: CeoVoiceLive | null = null;
  let mic: CeoVoiceMic | null = null;
  let stopWatching: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<Pick<CeoVoiceSnapshot, "micProblem" | "paused">> = {}) => {
    const next: CeoVoiceSnapshot = {
      session: live?.session ?? null,
      view: live?.session.getView() ?? null,
      unheard: live?.heard.unheard() ?? NOTHING_UNHEARD,
      micProblem: "micProblem" in patch ? (patch.micProblem ?? null) : snapshot.micProblem,
      paused: patch.paused ?? snapshot.paused,
    };
    const keys = Object.keys(next) as Array<keyof CeoVoiceSnapshot>;
    if (keys.every((key) => Object.is(next[key], snapshot[key]))) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    attach: (next: CeoVoiceLive | null) => {
      stopWatching?.();
      live = next;
      stopWatching = next?.session.subscribe(() => publish()) ?? null;
      publish();
    },
    setMic: (next: CeoVoiceMic | null) => {
      mic = next;
    },
    setMicProblem: (micProblem: CeoMicProblem | null) => publish({ micProblem }),
    refresh: () => publish(),
    pause: () => publish({ paused: true }),
    unpause: () => publish({ paused: false }),
    gesture: () => {
      if (snapshot.paused) {
        if (document.visibilityState === "visible") publish({ paused: false });
        return;
      }
      live?.player.unlock();
      mic?.unlock();
      if (live?.session.getView().phase === "asleep") live.session.wake();
    },
  };
}

/**
 * CEO mode's voice in this window, billed while open: open while `on` and the page is shown,
 * closed when it turns off, the page hides or unmounts, or the window closes. `micWanted` off is
 * read-aloud. `onTextFallback` reports a server that ended voice for now (cap, not set up, off).
 */
export function useCeoVoice(options: {
  readonly environmentId: EnvironmentId;
  readonly on: boolean;
  readonly micWanted: boolean;
  readonly onMicFailed: (problem: CeoMicProblem) => void;
  readonly onTextFallback: (view: CeoVoiceView) => void;
  /** Each action the voice took, once. */
  readonly onAction?: (action: CeoVoiceAction) => void;
  /** The server's two voice RPCs; the environment's connection unless a test brings its own. */
  readonly transport?: CeoVoiceTransport;
}): CeoVoiceControls {
  const { environmentId, on, micWanted } = options;
  const [store] = useState(createCeoVoiceStore);
  const [attempt, setAttempt] = useState(0);
  const { session, view, micProblem, unheard, paused } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
  );
  const micFailed = useEffectEvent((problem: CeoMicProblem) => {
    store.setMicProblem(problem);
    options.onMicFailed(problem);
  });
  const textFallback = useEffectEvent((ended: CeoVoiceView) => options.onTextFallback(ended));
  const voiceActed = useEffectEvent((action: CeoVoiceAction) => options.onAction?.(action));
  const startMuted = useEffectEvent(() => !micWanted);
  const transport = useEffectEvent(
    (environment: EnvironmentId) =>
      options.transport ??
      createCeoVoiceTransport({
        runtime: connectionAtomRuntime,
        registry: appAtomRegistry,
        environmentId: environment,
      }),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses the billed voice session and the mic while the page is hidden: a hidden tab must not listen or bill
  useEffect(() => {
    if (!on) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") store.pause();
    };
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      store.unpause();
    };
  }, [on, store]);

  const active = on && !paused;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the billed voice session and its audio output while voice is on and shown, and closes both when that ends
  useEffect(() => {
    if (!active) return;
    const context = new AudioContext({ latencyHint: "interactive" });
    const heard = createCeoVoiceHeard();
    let opened: CeoVoiceSession | null = null;
    const cut = (unplayedMs: number) => {
      heard.cut(unplayedMs);
      store.refresh();
    };
    const player = createCeoVoicePlayer({
      context,
      onPlayingChange: (playing) => opened?.playbackChanged(playing),
      onDropped: cut,
      cueMuted: ceoSoundsMuted,
    });
    const created = createCeoVoiceSession({
      transport: transport(environmentId),
      audio: {
        play: (pcm) => {
          const durationMs = ceoPcm16DurationMs(pcm);
          heard.audio(durationMs);
          if (!player.play(pcm)) cut(durationMs);
        },
        clear: () => cut(player.clear()),
        setWorkingCue: (working) => player.setWorkingCue(working),
      },
      mode: startMuted() ? "read" : "talk",
      source: "web",
      // A retry opens a fresh session; its count in the id tells the server's logs it is one.
      makeSessionId: () => `web-${attempt}-${randomUUID()}`,
    });
    opened = created;
    const actionsSeen = new Set<string>();
    let fellBack = false;
    // Subscribed before the store, so the transcript is placed before the page reads it.
    const stopWatching = created.subscribe(() => {
      const current = created.getView();
      heard.transcript(current.bubbles);
      for (const action of current.actions) {
        if (actionsSeen.has(action.key)) continue;
        actionsSeen.add(action.key);
        voiceActed(action);
      }
      if (fellBack || !current.textFallback) return;
      fellBack = true;
      textFallback(current);
    });
    store.attach({ session: created, heard, player });
    // Closing the window ends the stream with the socket anyway; this ends it a moment sooner.
    const onPageHide = () => created.close();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      stopWatching();
      created.close();
      store.attach(null);
      store.setMicProblem(null);
      player.close();
      void context.close().catch(() => {});
    };
  }, [environmentId, active, attempt, store]);

  // A session that ended (lost for good, or closed by the machine) needs no mic.
  const alive = view !== null && view.phase !== "ended";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the microphone, a device, open only while a live voice session is unmuted
  useEffect(() => {
    if (session === null || !alive) return;
    if (!micWanted) {
      session.mute();
      return;
    }
    session.unmute();
    store.setMicProblem(null);
    const controller = new AbortController();
    void openCeoVoiceMic({
      onChunk: (chunk) => session.micAudio(chunk),
      onLost: (problem) => micFailed(problem),
      signal: controller.signal,
    }).then((opened) => {
      if (controller.signal.aborted) return;
      if (opened.kind === "opened") store.setMic(opened.mic);
      else if (opened.kind === "failed") micFailed(opened.problem);
    });
    return () => {
      controller.abort();
      store.setMic(null);
    };
  }, [session, micWanted, alive, store]);

  return {
    view,
    micProblem,
    paused,
    unheard,
    typed: (text) => session?.typed(text),
    gesture: store.gesture,
    retry: () => setAttempt((count) => count + 1),
  };
}
