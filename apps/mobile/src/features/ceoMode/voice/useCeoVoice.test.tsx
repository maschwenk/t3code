import type { CeoVoiceStreamEnd } from "@t3tools/client-runtime/ceo-voice";
import type {
  CeoVoiceClientEvent,
  CeoVoiceConnectInput,
  CeoVoiceSendInput,
  CeoVoiceServerEvent,
} from "@t3tools/contracts/ceoVoice";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { act, type ReactElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// The phone's audio hardware: what the native module was asked to do, in order.
const native = vi.hoisted(() => {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const log: Array<string> = [];
  const state = {
    permission: true,
    startGate: null as Promise<void> | null,
    whileStarting: null as (() => void) | null,
    /** The engine runs from the end of a start to the next stop, as on the phone. */
    running: false,
  };
  const module = {
    requestPermission: async () => {
      log.push("permission");
      return state.permission;
    },
    start: async (options: { readonly capture: boolean }) => {
      log.push(options.capture ? "start talk" : "start read-aloud");
      state.whileStarting?.();
      if (state.startGate !== null) await state.startGate;
      state.running = true;
      return {
        voiceProcessing: options.capture,
        route: { output: "Speaker", outputType: "Speaker", input: "", headphones: false },
      };
    },
    stop: async (options: { readonly deactivate: boolean }) => {
      log.push(options.deactivate ? "stop" : "stop, session left to its new owner");
      state.running = false;
    },
    // This phone always has echo cancellation.
    setCapture: async (on: boolean) => {
      log.push(on ? "mic on" : "mic off");
      return true;
    },
    resume: async () => {
      log.push("resume");
    },
    enqueue: () => {},
    clear: () => {},
    setWorkingCue: () => {},
    addListener: (event: string, listener: (event: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return { remove: () => set.delete(listener) };
    },
  };
  const emit = (event: string, payload: unknown) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };
  const listening = () => [...listeners.values()].reduce((count, set) => count + set.size, 0);
  return { module, log, state, emit, listening };
});

// The machine at the other end of `ceo.voice.connect` and `ceo.voice.send`.
const machine = vi.hoisted(() => {
  const streams: Array<{
    readonly input: CeoVoiceConnectInput;
    readonly emit: (event: CeoVoiceServerEvent) => void;
    readonly end: (end: CeoVoiceStreamEnd) => void;
    closed: boolean;
  }> = [];
  const sent: Array<CeoVoiceClientEvent> = [];
  const transport = {
    connect: (
      input: CeoVoiceConnectInput,
      handlers: {
        readonly onEvent: (event: CeoVoiceServerEvent) => void;
        readonly onEnd: (end: CeoVoiceStreamEnd) => void;
      },
    ) => {
      const stream = { input, emit: handlers.onEvent, end: handlers.onEnd, closed: false };
      streams.push(stream);
      return () => {
        stream.closed = true;
      };
    },
    send: async (input: CeoVoiceSendInput) => {
      sent.push(...input.events);
      return "sent" as const;
    },
  };
  return { streams, sent, transport };
});

vi.mock("../../../native/ceoVoiceAudio", () => ({ ceoVoiceAudio: native.module }));
vi.mock("@t3tools/client-runtime/ceo-voice-transport", () => ({
  createCeoVoiceTransport: () => machine.transport,
}));
vi.mock("../../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../../state/atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("../../../lib/uuid", () => {
  let issued = 0;
  return { uuidv4: () => `voice-test-${++issued}` };
});
vi.mock("expo-audio", () => ({
  AudioModule: {},
  setAudioModeAsync: async () => {},
  setIsAudioActiveAsync: async () => {},
}));

import {
  acquireAudioSession,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../../lib/audioSession";
import { type CeoVoice, useCeoVoice } from "./useCeoVoice";

let voice: CeoVoice;

function Probe(props: {
  readonly environmentId?: string;
  readonly muted?: boolean;
  readonly onMuteChange?: (muted: boolean) => void;
}) {
  const result = useCeoVoice({
    environmentId: EnvironmentId.make(props.environmentId ?? "machine-a"),
    active: true,
    muted: props.muted ?? false,
    soundsMuted: false,
    title: "CEO mode",
    onMuteChange: props.onMuteChange ?? (() => {}),
  });
  useLayoutEffect(() => {
    voice = result;
  });
  return null;
}

const settle = async () => {
  for (let round = 0; round < 12; round++) await act(async () => {});
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((settled) => {
    resolve = settled;
  });
  return { promise, resolve };
};

const live = (muted = false): CeoVoiceServerEvent => ({
  type: "state",
  state: "live",
  muted,
  note: null,
});

let root: Root | null = null;
const render = async (element: ReactElement) => {
  root ??= createRoot(document.createElement("div"));
  const target = root;
  await act(async () => target.render(element));
  await settle();
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.log.length = 0;
  native.state.permission = true;
  native.state.startGate = null;
  native.state.whileStarting = null;
  native.state.running = false;
  machine.streams.length = 0;
  machine.sent.length = 0;
});

afterEach(async () => {
  const target = root;
  root = null;
  if (target !== null) act(() => target.unmount());
  await settle();
  vi.unstubAllGlobals();
});

describe("CEO mode voice's native audio on the card view", () => {
  it("leaves nothing running when the screen closes while the engine is starting", async () => {
    const engine = deferred();
    native.state.startGate = engine.promise;
    await render(<Probe />);
    expect(native.log).toEqual(["permission", "start talk"]);

    const target = root!;
    root = null;
    act(() => target.unmount());
    engine.resolve();
    await settle();

    expect(native.log).toEqual(["permission", "start talk", "stop"]);
    expect(native.state.running).toBe(false);
    expect(machine.streams).toEqual([]);
    expect(native.listening()).toBe(0);
    const reply = acquireAudioSession("speech");
    expect(isAudioSessionOwner(reply)).toBe(true);
    await releaseAudioSession(reply);
  });

  it("stops the old machine's call before starting the new one's, keeping the session up", async () => {
    await render(<Probe environmentId="machine-a" />);
    await render(<Probe environmentId="machine-b" />);

    const stop = native.log.indexOf("stop, session left to its new owner");
    expect(stop).toBeGreaterThan(native.log.indexOf("start talk"));
    expect(native.log.lastIndexOf("start talk")).toBeGreaterThan(stop);
    expect(machine.streams.map((stream) => stream.closed)).toEqual([true, false]);
    expect(voice.session).not.toBeNull();
    expect(native.state.running).toBe(true);
  });

  it("hands the audio session to a dictation without switching it off under the dictation", async () => {
    await render(<Probe />);
    const dictation = acquireAudioSession("recording");
    await settle();

    expect(native.log.at(-1)).toBe("stop, session left to its new owner");
    expect(voice.problem).toEqual({ kind: "busy" });
    expect(machine.streams[0]?.closed).toBe(true);
    await releaseAudioSession(dictation);
  });

  it("shows an audio failure raised while the engine starts, and stops the engine", async () => {
    native.state.whileStarting = () =>
      native.emit("onError", { message: "No microphone is available." });
    await render(<Probe />);

    expect(voice.problem).toEqual({ kind: "audio", message: "No microphone is available." });
    expect(native.log).toEqual(["permission", "start talk", "stop"]);
    expect(machine.streams).toEqual([]);
  });

  it("reads aloud without asking for the microphone, and opens it only on Talk", async () => {
    await render(<Probe muted />);
    expect(native.log).toEqual(["start read-aloud"]);
    expect(machine.streams[0]?.input.mode).toBe("read");
    act(() => machine.streams[0]?.emit(live(true)));

    await render(<Probe muted={false} />);
    expect(native.log).toEqual(["start read-aloud", "permission", "mic on"]);
    expect(machine.sent).toContainEqual({ type: "unmute" });
    expect(voice.view?.micOn).toBe(true);

    await render(<Probe muted />);
    expect(native.log.at(-1)).toBe("mic off");
    expect(machine.sent.at(-1)).toEqual({ type: "mute" });
  });

  it("keeps read-aloud going when the microphone is refused on Talk", async () => {
    native.state.permission = false;
    await render(<Probe muted />);
    await render(<Probe muted={false} />);
    expect(voice.problem).toEqual({ kind: "permission" });
    expect(native.log).not.toContain("mic on");

    await render(<Probe muted />);
    expect(voice.problem).toBeNull();
    expect(native.log.filter((step) => step === "start read-aloud")).toHaveLength(2);
  });

  it("keeps the microphone closed when the user mutes while the engine starts", async () => {
    const engine = deferred();
    native.state.startGate = engine.promise;
    await render(<Probe />);
    await render(<Probe muted />);
    engine.resolve();
    await settle();

    expect(machine.streams[0]?.input.mode).toBe("read");
    expect(native.log).toEqual(["permission", "start talk", "mic off"]);
    act(() => {
      machine.streams[0]?.emit(live(true));
      native.emit("onMic", { pcm: "AAAA", level: 6_000, durationMs: 40, heardCue: false });
    });
    await settle();
    expect(machine.sent.filter((event) => event.type === "audio")).toEqual([]);
  });

  it("stops the phone's audio and offers Try again when the stream ends for good", async () => {
    await render(<Probe />);
    act(() => {
      machine.streams[0]?.emit(live());
      machine.streams[0]?.end({ kind: "closed" });
    });
    await settle();

    expect(voice.problem).toEqual({ kind: "ended", message: null });
    expect(native.log.at(-1)).toBe("stop");
    expect(native.state.running).toBe(false);
    expect(native.listening()).toBe(0);

    act(() => voice.retry());
    await settle();
    expect(machine.streams).toHaveLength(2);
    expect(native.log.filter((step) => step === "start talk")).toHaveLength(2);
  });

  it("mutes on the headset's Pause, and wakes only a sleeping voice", async () => {
    const onMuteChange = vi.fn();
    await render(<Probe onMuteChange={onMuteChange} />);
    act(() => machine.streams[0]?.emit(live()));
    act(() => native.emit("onRemoteCommand", { command: "pause" }));
    await settle();
    expect(onMuteChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(machine.sent).not.toContainEqual({ type: "wake" });

    act(() =>
      machine.streams[0]?.emit({ type: "state", state: "asleep", muted: false, note: null }),
    );
    act(() => native.emit("onRemoteCommand", { command: "togglePlayPause" }));
    await settle();
    expect(machine.sent).toContainEqual({ type: "wake" });
    expect(onMuteChange).toHaveBeenCalledOnce();
  });

  it("shows voice paused while a call holds the audio, until Resume takes it back", async () => {
    await render(<Probe />);
    act(() => native.emit("onInterruption", { interrupted: true, echoCancellation: true }));
    expect(voice.paused).toBe(true);
    expect(voice.view?.micOn).toBe(false);

    act(() => voice.resume());
    await settle();
    expect(native.log.at(-1)).toBe("resume");
    act(() => native.emit("onInterruption", { interrupted: false, echoCancellation: false }));
    expect(voice.paused).toBe(false);
    expect(voice.view?.micOn).toBe(true);
    // The rebuilt engine came back without echo cancellation, and the warning shows.
    expect(voice.echoCancellation).toBe(false);
    expect(machine.streams).toHaveLength(1);
  });

  it("holds Talk while a call has the audio, then opens the mic and unmutes once it's back", async () => {
    await render(<Probe muted />);
    act(() => machine.streams[0]?.emit(live(true)));
    act(() => native.emit("onInterruption", { interrupted: true, echoCancellation: true }));
    await render(<Probe muted={false} />);

    expect(native.log).toEqual(["start read-aloud"]);
    expect(machine.sent).not.toContainEqual({ type: "unmute" });
    expect(voice.echoCancellation).toBe(true);

    act(() => native.emit("onInterruption", { interrupted: false, echoCancellation: true }));
    await settle();
    expect(native.log).toEqual(["start read-aloud", "permission", "mic on"]);
    expect(machine.sent).toContainEqual({ type: "unmute" });
    expect(voice.echoCancellation).toBe(true);
  });

  it("hangs up the voice stream during a long pause and opens a new one when the audio is back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await render(<Probe />);
      act(() =>
        machine.streams[0]?.emit({ type: "state", state: "asleep", muted: false, note: null }),
      );
      act(() => native.emit("onInterruption", { interrupted: true, echoCancellation: true }));

      // Siri or a declined call: the stream stays.
      act(() => vi.advanceTimersByTime(5_000));
      expect(machine.streams[0]?.closed).toBe(false);
      // Taps and headset presses don't wake the server for a phone that can't hear it.
      act(() => voice.wake());
      act(() => native.emit("onRemoteCommand", { command: "togglePlayPause" }));
      await settle();
      expect(machine.sent).not.toContainEqual({ type: "wake" });

      // Still paused: the stream closes, which stops billing and new cards waking the server.
      act(() => vi.advanceTimersByTime(5_000));
      expect(machine.streams[0]?.closed).toBe(true);
      expect(voice.paused).toBe(true);
      expect(voice.problem).toBeNull();
      expect(native.state.running).toBe(true);

      act(() => native.emit("onInterruption", { interrupted: false, echoCancellation: true }));
      await settle();
      expect(machine.streams).toHaveLength(2);
      expect(machine.streams[1]?.input.mode).toBe("talk");
      expect(machine.streams[1]?.closed).toBe(false);
      expect(voice.paused).toBe(false);
      expect(voice.session).not.toBeNull();
      expect(voice.view?.phase).toBe("starting");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the stream through a short pause", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await render(<Probe />);
      act(() => machine.streams[0]?.emit(live()));
      act(() => native.emit("onInterruption", { interrupted: true, echoCancellation: true }));
      act(() => vi.advanceTimersByTime(4_000));
      act(() => native.emit("onInterruption", { interrupted: false, echoCancellation: true }));
      act(() => vi.advanceTimersByTime(20_000));

      expect(machine.streams).toHaveLength(1);
      expect(machine.streams[0]?.closed).toBe(false);
      expect(voice.view?.micOn).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
