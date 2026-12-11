import { describe, expect, it } from "vite-plus/test";

import { ceoActionWakesVoice, ceoHeadsetAction, ceoVoiceOffered } from "./ceoVoiceRules";

describe("headset presses and lock-screen buttons during CEO mode voice", () => {
  it("wakes a sleeping voice with a press or Play, and leaves it asleep on Pause", () => {
    expect(ceoHeadsetAction("togglePlayPause", { asleep: true, muted: false })).toBe("wake");
    expect(ceoHeadsetAction("play", { asleep: true, muted: true })).toBe("wake");
    expect(ceoHeadsetAction("pause", { asleep: true, muted: false })).toBe("none");
  });

  it("mutes a talking voice on Pause or a press instead of waking it", () => {
    expect(ceoHeadsetAction("pause", { asleep: false, muted: false })).toBe("mute");
    expect(ceoHeadsetAction("togglePlayPause", { asleep: false, muted: false })).toBe("mute");
    expect(ceoHeadsetAction("play", { asleep: false, muted: false })).toBe("none");
  });

  it("never opens the microphone from a headset or the lock screen", () => {
    for (const command of ["togglePlayPause", "play", "pause"] as const) {
      expect(ceoHeadsetAction(command, { asleep: false, muted: true })).toBe("none");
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
});

describe("which card taps wake a sleeping voice", () => {
  it("wakes for actions on the card, not for opening its thread", () => {
    expect(ceoActionWakesVoice({ kind: "skip" })).toBe(true);
    expect(ceoActionWakesVoice({ kind: "settle" })).toBe(true);
    expect(ceoActionWakesVoice({ kind: "open" })).toBe(false);
  });
});
