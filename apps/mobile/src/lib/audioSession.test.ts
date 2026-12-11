import { beforeEach, expect, it, vi } from "vite-plus/test";

// Expo Audio's native side, reduced to what the session code relies on: the calls it makes, and
// the global gate `setIsAudioActiveAsync` sets, which makes every play() a no-op while it is off.
const native = vi.hoisted(() => ({
  enabled: true,
  calls: [] as string[],
  modeGate: null as Promise<void> | null,
}));
vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: () => {} },
  setAudioModeAsync: async (mode: { readonly interruptionMode?: string }) => {
    native.calls.push(`mode:${mode.interruptionMode ?? "unchanged"}`);
    if (native.modeGate !== null) await native.modeGate;
  },
  setIsAudioActiveAsync: async (active: boolean) => {
    native.calls.push(`active:${active}`);
    native.enabled = active;
  },
}));

import {
  acquireAudioSession,
  activateAudioSession,
  playInterfaceSound,
  releaseAudioSession,
} from "./audioSession";

class FakeChime {
  playing = false;
  plays = 0;
  keptSessionOnPause = false;
  play() {
    if (!native.enabled) return;
    this.playing = true;
    this.plays += 1;
  }
  pause(deactivateSession?: boolean) {
    this.playing = false;
    this.keptSessionOnPause = deactivateSession === false;
  }
  async seekTo(_seconds: number) {}
}

beforeEach(() => {
  native.enabled = true;
  native.calls = [];
  native.modeGate = null;
});

it("plays after dictation turned audio off, in the mode that leaves other apps' audio playing", async () => {
  const dictation = acquireAudioSession("recording");
  await activateAudioSession(dictation);
  await releaseAudioSession(dictation);
  expect(native.enabled).toBe(false);
  native.calls = [];

  const chime = new FakeChime();
  await playInterfaceSound(chime);
  expect(chime.plays).toBe(1);
  expect(native.calls).toEqual(["mode:mixWithOthers", "active:true"]);
});

it("leaves the session alone while dictation holds it", async () => {
  const dictation = acquireAudioSession("recording");
  await activateAudioSession(dictation);
  native.calls = [];

  const chime = new FakeChime();
  await playInterfaceSound(chime);
  // Any mode change would stop the recorder.
  expect(native.calls).toEqual([]);
  expect(chime.plays).toBe(0);
  await releaseAudioSession(dictation);
});

it("gives way to dictation that starts while the chime is being prepared", async () => {
  let openGate = () => {};
  native.modeGate = new Promise((resolve) => {
    openGate = () => resolve();
  });
  const chime = new FakeChime();
  const playing = playInterfaceSound(chime);
  await vi.waitFor(() => expect(native.calls).toEqual(["mode:mixWithOthers"]));

  const dictation = acquireAudioSession("recording");
  openGate();
  await playing;
  expect(native.calls).toEqual(["mode:mixWithOthers"]);
  expect(chime.plays).toBe(0);
  await releaseAudioSession(dictation);
});

it("stops a chime still ringing when dictation starts, keeping the session up for it", async () => {
  const chime = new FakeChime();
  await playInterfaceSound(chime);
  expect(chime.playing).toBe(true);

  const dictation = acquireAudioSession("recording");
  expect(chime.playing).toBe(false);
  expect(chime.keptSessionOnPause).toBe(true);
  await releaseAudioSession(dictation);
});
