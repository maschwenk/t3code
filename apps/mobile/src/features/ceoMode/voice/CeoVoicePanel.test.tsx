import type { CeoVoiceView } from "@t3tools/client-runtime/ceo-voice";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Passthrough, linking } = vi.hoisted(() => ({
  Passthrough: ({ children }: { children?: ReactNode }) => children,
  linking: { openSettings: vi.fn(async () => {}) },
}));

vi.mock("react-native", () => ({ View: Passthrough, Linking: linking }));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../../lib/clock", () => ({ useDeadlinePassed: () => false }));

import { CeoVoicePanel } from "./CeoVoicePanel";
import type { CeoVoiceProblem } from "./useCeoVoice";

const asleep: CeoVoiceView = {
  phase: "asleep",
  muted: false,
  micOn: true,
  reconnecting: false,
  note: null,
  failure: null,
  textFallback: false,
  bubbles: [],
  card: null,
  actions: [],
  usage: null,
  playing: false,
  working: false,
  userSpeaking: false,
};

let root: Root | null = null;
let container: HTMLDivElement;
const onRetry = vi.fn();
const onWake = vi.fn();

// A problem stops the call, so the panel has no voice state then.
const show = (props: { readonly problem?: CeoVoiceProblem; readonly paused?: boolean }) => {
  root ??= createRoot(container);
  const target = root;
  act(() =>
    target.render(
      <CeoVoicePanel
        view={props.problem === undefined ? asleep : null}
        problem={props.problem ?? null}
        route={null}
        echoCancellation
        muted={false}
        paused={props.paused ?? false}
        voiceCardTitle={null}
        notes={[]}
        undoableIds={new Set()}
        undoneIds={new Set()}
        onUndo={() => {}}
        onToggleMic={() => {}}
        onWake={onWake}
        onRetry={onRetry}
        onResume={() => {}}
      />,
    ),
  );
};

const buttons = () => [...container.querySelectorAll("button")].map((button) => button.textContent);
const press = (label: string) => {
  const button = [...container.querySelectorAll("button")].find(
    (each) => each.textContent === label,
  );
  if (button === undefined) throw new Error(`no ${label} button`);
  act(() => button.click());
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  onRetry.mockClear();
  onWake.mockClear();
  linking.openSettings.mockClear();
});

afterEach(() => {
  const target = root;
  root = null;
  if (target !== null) act(() => target.unmount());
  vi.unstubAllGlobals();
});

describe("the voice panel's buttons on the card view", () => {
  it("offers Settings and Try again when the microphone was refused", () => {
    show({ problem: { kind: "permission" } });
    expect(buttons()).toEqual(["Open Settings", "Try again", "Mute"]);

    press("Open Settings");
    expect(linking.openSettings).toHaveBeenCalledOnce();
    // Back from Settings with the microphone allowed, the voice starts without a mode switch.
    press("Try again");
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("offers only Try again for other problems", () => {
    show({ problem: { kind: "audio", message: "The audio route kept changing." } });
    expect(buttons()).toEqual(["Try again", "Mute"]);
    press("Try again");
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("offers Wake on a sleeping voice, but not while a call has the audio", () => {
    show({});
    expect(buttons()).toEqual(["Mute", "Wake"]);
    press("Wake");
    expect(onWake).toHaveBeenCalledOnce();

    show({ paused: true });
    expect(buttons()).toEqual(["Resume", "Mute"]);
  });
});
