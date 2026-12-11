// @effect-diagnostics globalTimers:off - Browser audio callbacks, outside an Effect runtime.
import {
  type CeoVoiceSession,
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
import { type CeoMicProblem, type CeoVoiceMic, openCeoVoiceMic } from "./ceoVoiceMic";
import { createCeoVoicePlayer } from "./ceoVoicePlayer";

export interface CeoVoiceControls {
  /** Null while voice is off. */
  readonly view: CeoVoiceView | null;
  /** Why the mic is off although voice wanted it, until it is turned on again. */
  readonly micProblem: CeoMicProblem | null;
  readonly typed: (text: string) => void;
  readonly wake: () => void;
}

interface CeoVoiceSnapshot {
  readonly session: CeoVoiceSession | null;
  readonly view: CeoVoiceView | null;
  readonly micProblem: CeoMicProblem | null;
}

/** The open session, its view and the mic's trouble: outside systems the page reads, not React state. */
function createCeoVoiceStore() {
  let snapshot: CeoVoiceSnapshot = { session: null, view: null, micProblem: null };
  let stopWatching: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const update = (patch: {
    readonly session?: CeoVoiceSession | null;
    readonly micProblem?: CeoMicProblem | null;
  }) => {
    const session = "session" in patch ? (patch.session ?? null) : snapshot.session;
    const micProblem = "micProblem" in patch ? (patch.micProblem ?? null) : snapshot.micProblem;
    const view = session?.getView() ?? null;
    if (
      session === snapshot.session &&
      view === snapshot.view &&
      micProblem === snapshot.micProblem
    ) {
      return;
    }
    snapshot = { session, view, micProblem };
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
    attach: (session: CeoVoiceSession | null) => {
      stopWatching?.();
      stopWatching = session?.subscribe(() => update({})) ?? null;
      update({ session });
    },
    setMicProblem: (micProblem: CeoMicProblem | null) => update({ micProblem }),
  };
}

/**
 * CEO mode's voice in this window, billed while open: open while `on`, closed when it turns
 * off, the page unmounts or the window closes. `micWanted` off is read-aloud. `onTextFallback`
 * reports a server that ended voice for now (cap reached, not set up, switched off).
 */
export function useCeoVoice(options: {
  readonly environmentId: EnvironmentId;
  readonly on: boolean;
  readonly micWanted: boolean;
  readonly onMicFailed: (problem: CeoMicProblem) => void;
  readonly onTextFallback: (view: CeoVoiceView) => void;
}): CeoVoiceControls {
  const { environmentId, on, micWanted } = options;
  const [store] = useState(createCeoVoiceStore);
  const { session, view, micProblem } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const micFailed = useEffectEvent((problem: CeoMicProblem) => {
    store.setMicProblem(problem);
    options.onMicFailed(problem);
  });
  const textFallback = useEffectEvent((ended: CeoVoiceView) => options.onTextFallback(ended));
  const startMuted = useEffectEvent(() => !micWanted);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the billed voice session and its audio output while voice is on, and closes both when it turns off or the page goes away
  useEffect(() => {
    if (!on) return;
    const context = new AudioContext({ latencyHint: "interactive" });
    let opened: CeoVoiceSession | null = null;
    const player = createCeoVoicePlayer({
      context,
      onPlayingChange: (playing) => opened?.playbackChanged(playing),
      cueMuted: ceoSoundsMuted,
    });
    const created = createCeoVoiceSession({
      transport: createCeoVoiceTransport({
        runtime: connectionAtomRuntime,
        registry: appAtomRegistry,
        environmentId,
      }),
      audio: player,
      mode: startMuted() ? "read" : "talk",
      source: "web",
      makeSessionId: () => `web-${randomUUID()}`,
    });
    opened = created;
    let fellBack = false;
    const stopWatching = created.subscribe(() => {
      const current = created.getView();
      if (fellBack || !current.textFallback) return;
      fellBack = true;
      textFallback(current);
    });
    store.attach(created);
    // Closing the window ends the stream with the socket anyway; this ends it a moment sooner.
    const onPageHide = () => created.close();
    // Any key or click on the page: audio may start, and a session that hung up wakes.
    const onGesture = (event: Event) => {
      if (event instanceof KeyboardEvent && event.repeat) return;
      player.unlock();
      created.wake();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("keydown", onGesture, true);
    window.addEventListener("pointerdown", onGesture, true);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("keydown", onGesture, true);
      window.removeEventListener("pointerdown", onGesture, true);
      stopWatching();
      created.close();
      store.attach(null);
      player.close();
      void context.close().catch(() => {});
    };
  }, [environmentId, on, store]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the microphone, a device, open only while voice is on and unmuted
  useEffect(() => {
    if (session === null) return;
    if (!micWanted) {
      session.mute();
      return;
    }
    session.unmute();
    store.setMicProblem(null);
    let mic: CeoVoiceMic | null = null;
    let cancelled = false;
    void openCeoVoiceMic({
      onChunk: (chunk) => session.micAudio(chunk),
      onLost: (problem) => {
        if (!cancelled) micFailed(problem);
      },
    }).then((opened) => {
      if (!opened.ok) {
        if (!cancelled) micFailed(opened.problem);
        return;
      }
      if (cancelled) opened.mic.stop();
      else mic = opened.mic;
    });
    return () => {
      cancelled = true;
      mic?.stop();
    };
  }, [session, micWanted, store]);

  return {
    view,
    micProblem,
    typed: (text) => session?.typed(text),
    wake: () => session?.wake(),
  };
}
