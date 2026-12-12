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
  /** Voice stopped while the page was hidden; only `resume` brings it back. */
  readonly paused: boolean;
  /** Per assistant bubble, the text that never played. */
  readonly unheard: CeoVoiceUnheard;
  readonly typed: (text: string) => void;
  /** Any key press or click in CEO mode: lets the browser start audio. Never wakes or resumes. */
  readonly unlock: () => void;
  /** The user acted on the cards or pressed a plain key on them: also wakes a sleeping voice. */
  readonly wake: () => void;
  /** From the click that turns voice on: its audio starts inside the click, as Safari requires. */
  readonly startAudio: () => void;
  /** The Resume button: brings back voice paused while the window was hidden. */
  readonly resume: () => void;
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
  // Safari starts an audio context made outside a click suspended, and the voice would play to
  // nothing: the click that turns voice on makes it, and the session plays through it.
  let output: AudioContext | null = null;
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
  const openOutput = () => {
    if (output === null || output.state === "closed") {
      output = new AudioContext({ latencyHint: "interactive" });
    }
    if (output.state === "suspended") void output.resume().catch(() => {});
    return output;
  };
  const unlock = () => {
    live?.player.unlock();
    mic?.unlock();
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
    openOutput,
    closeOutput: () => {
      const closing = output;
      output = null;
      void closing?.close().catch(() => {});
    },
    unlock,
    wake: () => {
      unlock();
      if (live?.session.getView().phase === "asleep") live.session.wake();
    },
    startAudio: () => {
      if (!snapshot.paused) openOutput();
    },
    resume: () => {
      if (!snapshot.paused || document.visibilityState !== "visible") return;
      openOutput();
      publish({ paused: false });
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the billed voice session while voice is on and shown, and closes it when that ends
  useEffect(() => {
    // Turned on while hidden: the pause above lands on the next render, and nothing opens first.
    if (!active || document.visibilityState === "hidden") return;
    const heard = createCeoVoiceHeard();
    let opened: CeoVoiceSession | null = null;
    const cut = (unplayedMs: number, ended: boolean) => {
      heard.cut(unplayedMs, ended);
      store.refresh();
    };
    const player = createCeoVoicePlayer({
      context: store.openOutput(),
      onPlayingChange: (playing) => opened?.playbackChanged(playing),
      onDropped: (unplayedMs) => cut(unplayedMs, false),
      cueMuted: ceoSoundsMuted,
    });
    const created = createCeoVoiceSession({
      transport: transport(environmentId),
      audio: {
        play: (pcm) => {
          const played = player.play(pcm);
          heard.audio(ceoPcm16DurationMs(pcm), played);
          if (!played) store.refresh();
        },
        // The server drops the rest of the answer, or the stream is over: its words can be judged.
        clear: () => cut(player.clear(), true),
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
    };
  }, [environmentId, active, attempt, store]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the audio output, a device, once voice is off or paused, after the session above let go of it
  useEffect(() => {
    if (!active) {
      store.closeOutput();
      return;
    }
    return () => store.closeOutput();
  }, [active, store]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases an audio output a click made for voice that then never came on, when the page goes
  useEffect(() => () => store.closeOutput(), [store]);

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
    }).then(
      (opened) => {
        if (controller.signal.aborted) return;
        if (opened.kind === "opened") store.setMic(opened.mic);
        else if (opened.kind === "failed") micFailed(opened.problem);
      },
      () => {
        if (!controller.signal.aborted) micFailed("failed");
      },
    );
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
    unlock: store.unlock,
    wake: store.wake,
    startAudio: store.startAudio,
    resume: store.resume,
    retry: () => {
      store.startAudio();
      setAttempt((count) => count + 1);
    },
  };
}
