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
  isAudioSessionOwner,
  playInterfaceSound,
  releaseAudioSession,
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
