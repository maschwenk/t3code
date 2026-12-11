import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const audio = vi.hoisted(() => ({
  setMode: vi.fn(async (_mode: unknown) => {}),
  setActive: vi.fn(async (_active: boolean) => {}),
}));

vi.mock("expo-audio", () => ({
  AudioModule: {},
  setAudioModeAsync: audio.setMode,
  setIsAudioActiveAsync: audio.setActive,
}));

import {
  acquireAudioSession,
  activateAudioSession,
  endVoiceCall,
  isAudioSessionOwner,
  playInterfaceSound,
  releaseAudioSession,
  runVoiceCallTask,
} from "./audioSession";

const held: Array<ReturnType<typeof acquireAudioSession>> = [];
const take = (...args: Parameters<typeof acquireAudioSession>) => {
  const token = acquireAudioSession(...args);
  held.push(token);
  return token;
};

afterEach(async () => {
  for (const token of held.splice(0)) await releaseAudioSession(token);
  audio.setMode.mockClear();
  audio.setActive.mockClear();
});

describe("CEO mode's voice call and the app's one audio session", () => {
  it("keeps chimes, replies read aloud and videos out while a voice call talks", async () => {
    const endCall = vi.fn();
    const call = take("voice", endCall);
    expect(await activateAudioSession(call)).toBe(true);
    // The call configures the native session itself (voice chat with echo cancellation).
    expect(audio.setMode).not.toHaveBeenCalled();

    expect(isAudioSessionOwner(take("playback"))).toBe(false);
    expect(isAudioSessionOwner(take("speech"))).toBe(false);
    const chime = { play: vi.fn(), pause: vi.fn(), seekTo: vi.fn(async () => {}) };
    await playInterfaceSound(chime);
    expect(chime.play).not.toHaveBeenCalled();

    expect(endCall).not.toHaveBeenCalled();
    expect(isAudioSessionOwner(call)).toBe(true);
  });

  it("ends the voice call when a dictation starts, and never cuts into a dictation", async () => {
    const endCall = vi.fn();
    const call = take("voice", endCall);
    const dictation = take("recording");
    expect(endCall).toHaveBeenCalledOnce();
    expect(isAudioSessionOwner(dictation)).toBe(true);
    expect(isAudioSessionOwner(take("voice"))).toBe(false);
    expect(await activateAudioSession(call)).toBe(false);
  });

  it("lets a new voice call replace the old one, and hands the session back when it ends", async () => {
    const endFirst = vi.fn();
    const first = take("voice", endFirst);
    const second = take("voice");
    expect(endFirst).toHaveBeenCalledOnce();
    expect(isAudioSessionOwner(first)).toBe(false);

    await releaseAudioSession(second);
    const reply = take("speech");
    expect(isAudioSessionOwner(reply)).toBe(true);
  });
});

describe("starting and stopping the voice call's native audio in the session queue", () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  };

  it("stops a call that ended while its engine was starting after the start, never before it", async () => {
    const steps: Array<string> = [];
    const call = take("voice");
    const engine = deferred<void>();
    const started = runVoiceCallTask(call, async () => {
      steps.push("start");
      await engine.promise;
      steps.push("started");
    });
    await vi.waitFor(() => expect(steps).toEqual(["start"]));
    const ended = endVoiceCall(call, async (deactivate) => {
      steps.push(`stop, deactivate ${deactivate}`);
    });
    for (let tick = 0; tick < 5; tick++) await Promise.resolve();
    expect(steps).toEqual(["start"]);

    engine.resolve();
    await Promise.all([started, ended]);
    expect(steps).toEqual(["start", "started", "stop, deactivate true"]);
    expect(isAudioSessionOwner(take("speech"))).toBe(true);
  });

  it("never starts the engine for a call that ended before its turn in the queue", async () => {
    const start = vi.fn(async () => "started");
    const call = take("voice");
    const started = runVoiceCallTask(call, start);
    await endVoiceCall(call, async () => {});
    expect(await started).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it("runs the old machine's stop before the new machine's start, leaving the session active", async () => {
    const steps: Array<string> = [];
    const first = take("voice");
    await runVoiceCallTask(first, async () => steps.push("start first"));
    // The screen switched machines: the old call's cleanup runs, then the new call starts.
    const ended = endVoiceCall(first, async (deactivate) => {
      steps.push(`stop first, deactivate ${deactivate}`);
    });
    const second = take("voice");
    const started = runVoiceCallTask(second, async () => steps.push("start second"));
    await Promise.all([ended, started]);
    expect(steps).toEqual(["start first", "stop first, deactivate false", "start second"]);
    expect(isAudioSessionOwner(second)).toBe(true);
  });

  it("leaves a dictation's session active when the dictation ends the call", async () => {
    const stop = vi.fn(async (_deactivate: boolean) => {});
    const call = take("voice", () => void endVoiceCall(call, stop));
    await runVoiceCallTask(call, async () => {});
    const dictation = take("recording");
    expect(await activateAudioSession(dictation)).toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith(false);
    expect(isAudioSessionOwner(dictation)).toBe(true);
    expect(await runVoiceCallTask(call, async () => "mic on")).toBeNull();
  });
});
