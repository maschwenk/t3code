import { describe, expect, it } from "vite-plus/test";

import { ceoActionWakesVoice, ceoHeadsetAction, ceoVoiceOffered } from "./ceoVoiceRules";

const awake = { asleep: false, muted: false, paused: false };
const asleep = { asleep: true, muted: false, paused: false };

describe("headset presses and lock-screen buttons during CEO mode voice", () => {
  it("wakes a sleeping voice with a press or Play, and leaves it asleep on Pause", () => {
    expect(ceoHeadsetAction("togglePlayPause", asleep)).toBe("wake");
    expect(ceoHeadsetAction("play", { ...asleep, muted: true })).toBe("wake");
    expect(ceoHeadsetAction("pause", asleep)).toBe("none");
  });

  it("mutes a talking voice on Pause or a press instead of waking it", () => {
    expect(ceoHeadsetAction("pause", awake)).toBe("mute");
    expect(ceoHeadsetAction("togglePlayPause", awake)).toBe("mute");
    expect(ceoHeadsetAction("play", awake)).toBe("none");
  });

  it("never opens the microphone from a headset or the lock screen", () => {
    for (const command of ["togglePlayPause", "play", "pause"] as const) {
      expect(ceoHeadsetAction(command, { ...awake, muted: true })).toBe("none");
    }
  });

  it("leaves the voice alone while a call or another app has the audio", () => {
    for (const command of ["togglePlayPause", "play", "pause"] as const) {
      expect(ceoHeadsetAction(command, { ...asleep, paused: true })).toBe("none");
      expect(ceoHeadsetAction(command, { ...awake, paused: true })).toBe("none");
    }
  });
});

describe("whether the card view offers voice on a machine", () => {
  it("offers voice on a connected machine that has it", () => {
    expect(ceoVoiceOffered({ connected: true, voice: true }, false)).toBe(true);
    expect(ceoVoiceOffered({ connected: true, voice: false }, true)).toBe(false);
  });

  it("doesn't start voice on a machine that isn't connected", () => {
    expect(ceoVoiceOffered({ connected: false, voice: true }, false)).toBe(false);
  });

  it("keeps a running voice through a dropped connection, even with the machine's config gone", () => {
    expect(ceoVoiceOffered({ connected: false, voice: true }, true)).toBe(true);
    expect(ceoVoiceOffered({ connected: false, voice: null }, true)).toBe(true);
    expect(ceoVoiceOffered({ connected: false, voice: false }, true)).toBe(false);
  });

  it("keeps a running voice while a reconnected machine's settings load", () => {
    expect(ceoVoiceOffered({ connected: true, voice: null }, true)).toBe(true);
    expect(ceoVoiceOffered({ connected: true, voice: null }, false)).toBe(false);
  });
});

describe("which card taps wake a sleeping voice", () => {
  it("wakes for actions on the card, not for opening its thread", () => {
    expect(ceoActionWakesVoice({ kind: "skip" })).toBe(true);
    expect(ceoActionWakesVoice({ kind: "settle" })).toBe(true);
    expect(ceoActionWakesVoice({ kind: "open" })).toBe(false);
  });
});
