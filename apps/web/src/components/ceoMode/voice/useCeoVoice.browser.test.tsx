import type { CeoVoiceStreamEnd, CeoVoiceTransport } from "@t3tools/client-runtime/ceo-voice";
import type {
  CeoVoiceClientEvent,
  CeoVoiceConnectInput,
  CeoVoiceServerEvent,
} from "@t3tools/contracts/ceoVoice";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../../test/render";
import { CeoVoicePanel } from "./CeoVoicePanel";
import { useCeoVoice } from "./useCeoVoice";

interface Stream {
  readonly input: CeoVoiceConnectInput;
  readonly emit: (event: CeoVoiceServerEvent) => void;
  readonly end: (end: CeoVoiceStreamEnd) => void;
  closed: boolean;
}

/** Stands in for the machine's two voice RPCs: keeps each stream and what the page sent. */
function fakeVoiceServer() {
  const streams: Array<Stream> = [];
  const sent: Array<CeoVoiceClientEvent> = [];
  const transport: CeoVoiceTransport = {
    connect: (input, handlers) => {
      const stream: Stream = { input, emit: handlers.onEvent, end: handlers.onEnd, closed: false };
      streams.push(stream);
      return () => {
        stream.closed = true;
      };
    },
    send: async (input) => {
      sent.push(...input.events);
      return "sent";
    },
  };
  return { transport, streams, sent };
}

/**
 * The voice panel with the page's controls around it: turning voice off and on, the mic setting
 * (what the mode switch and the mic key change), and going back to the cards.
 */
function VoiceHarness(props: {
  readonly transport: CeoVoiceTransport;
  readonly on?: boolean;
  readonly micWanted?: boolean;
}) {
  const [on, setOn] = useState(props.on ?? true);
  const [micWanted, setMicWanted] = useState(props.micWanted ?? true);
  const voice = useCeoVoice({
    environmentId: EnvironmentId.make("environment-voice"),
    on,
    micWanted,
    onMicFailed: () => undefined,
    onTextFallback: () => undefined,
    transport: props.transport,
  });
  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (!on) voice.startAudio();
          setOn(!on);
        }}
      >
        {on ? "Turn voice off" : "Turn voice on"}
      </button>
      <button
        type="button"
        onClick={() => {
          setMicWanted(!micWanted);
          voice.startAudio();
        }}
      >
        Switch the mic
      </button>
      <button type="button" onClick={voice.wake}>
        Act on the card
      </button>
      {on ? (
        <CeoVoicePanel
          view={voice.view}
          paused={voice.paused}
          unheard={voice.unheard}
          micWanted={micWanted}
          micProblem={voice.micProblem}
          keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
          onMicToggle={() => setMicWanted(!micWanted)}
          onTyped={voice.typed}
          onUnlock={voice.unlock}
          onResume={voice.resume}
          onRetry={voice.retry}
        />
      ) : null}
    </>
  );
}

/** A tone in place of the user's mic: a real stream whose track really ends when stopped. */
function toneMicrophone() {
  const context = new AudioContext();
  const tone = context.createOscillator();
  const destination = context.createMediaStreamDestination();
  tone.connect(destination);
  tone.start();
  return { stream: destination.stream, close: () => context.close() };
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

/**
 * The user's mic, granted only after a click on the panel: browsers run audio only after one,
 * and the mic's audio starts once it is granted. A tone stands in for the user.
 */
function micAfterClick() {
  let grant!: (stream: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grant = resolve;
  });
  const getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockReturnValueOnce(permission);
  let tone: ReturnType<typeof toneMicrophone> | null = null;
  return {
    getUserMedia,
    track: () => tone!.stream.getAudioTracks()[0]!,
    /** Clicks the voice panel, grants the mic, and waits for its audio to reach the machine. */
    goLive: async (server: ReturnType<typeof fakeVoiceServer>) => {
      await userEvent.click(page.getByRole("region", { name: "Voice" }));
      tone = toneMicrophone();
      getUserMedia.mockResolvedValue(tone.stream);
      grant(tone.stream);
      await vi.waitFor(() => expect(server.streams).toHaveLength(1));
      server.streams[0]!.emit({ type: "state", state: "live", muted: false, note: null });
      await vi.waitFor(() =>
        expect(server.sent.some((event) => event.type === "audio")).toBe(true),
      );
    },
    [Symbol.asyncDispose]: async () => {
      getUserMedia.mockRestore();
      await tone?.close();
    },
  };
}

describe("useCeoVoice", () => {
  it("shows that the server is still working if I turn off the mic after a pick", async () => {
    const server = fakeVoiceServer();
    await using screen = await render(
      <VoiceHarness transport={server.transport} micWanted={false} />,
    );
    await vi.waitFor(() => expect(server.streams).toHaveLength(1));
    const stream = server.streams[0]!;
    await act(() => {
      stream.emit({ type: "state", state: "live", muted: true, note: null, working: true });
      stream.emit({
        type: "transcript",
        turn: 0,
        via: "voice",
        speaker: "user",
        text: "Let's do option three.",
      });
    });
    await expect.element(screen.getByText("Live · working on it")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Mic off/ })).toBeVisible();
    await act(() =>
      stream.emit({ type: "state", state: "live", muted: true, note: null, working: false }),
    );
    await expect.element(screen.getByText("Live · reading aloud, mic off")).toBeVisible();
  });

  it("stops the voice session and the mic while the window is hidden, and only Resume brings them back", async () => {
    const server = fakeVoiceServer();
    await using mic = micAfterClick();
    await using screen = await render(<VoiceHarness transport={server.transport} />);
    await mic.goLive(server);
    expect(mic.getUserMedia).toHaveBeenCalledOnce();
    expect(mic.track().readyState).toBe("live");
    try {
      await act(() => setVisibility("hidden"));
      expect(server.streams[0]!.closed).toBe(true);
      await vi.waitFor(() => expect(mic.track().readyState).toBe("ended"));
      await expect.element(screen.getByText("Paused while this window was hidden")).toBeVisible();
      // Nothing listens while paused, so there is no live mic to show, and typing goes nowhere.
      await expect.element(screen.getByRole("button", { name: /Mic on/ })).not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("textbox", { name: "Type to the voice" }))
        .toBeDisabled();

      // Showing the window again, a click on the panel, acting on the card, and changing the mic
      // setting all leave it paused: nothing reopens, so nothing listens or bills.
      await act(() => setVisibility("visible"));
      await userEvent.click(screen.getByText("Paused while this window was hidden"));
      await screen.getByRole("button", { name: "Act on the card" }).click();
      await screen.getByRole("button", { name: "Switch the mic" }).click();
      await expect.element(screen.getByText("Paused while this window was hidden")).toBeVisible();
      expect(server.streams).toHaveLength(1);
      expect(mic.getUserMedia).toHaveBeenCalledOnce();

      await screen.getByRole("button", { name: "Resume" }).click();
      await vi.waitFor(() => expect(server.streams).toHaveLength(2));
      // The mic setting changed while paused: it comes back reading aloud.
      expect(server.streams[1]!.input.mode).toBe("read");
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("opens nothing while the window is hidden, whether voice starts there or is turned back on", async () => {
    const server = fakeVoiceServer();
    setVisibility("hidden");
    try {
      await using screen = await render(
        <VoiceHarness transport={server.transport} micWanted={false} />,
      );
      await expect.element(screen.getByText("Paused while this window was hidden")).toBeVisible();
      expect(server.streams).toHaveLength(0);

      await screen.getByRole("button", { name: "Turn voice off" }).click();
      await screen.getByRole("button", { name: "Turn voice on" }).click();
      await expect.element(screen.getByText("Paused while this window was hidden")).toBeVisible();
      expect(server.streams).toHaveLength(0);

      await act(() => setVisibility("visible"));
      await screen.getByRole("button", { name: "Resume" }).click();
      await vi.waitFor(() => expect(server.streams).toHaveLength(1));
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("makes its audio output inside the click that turns voice on or resumes it, as Safari requires", async () => {
    const server = fakeVoiceServer();
    const made: Array<{ readonly panelShown: boolean; readonly resumeShown: boolean }> = [];
    const RealAudioContext = window.AudioContext;
    vi.stubGlobal(
      "AudioContext",
      class extends RealAudioContext {
        constructor(options?: AudioContextOptions) {
          super(options);
          made.push({
            panelShown: document.querySelector("[data-ceo-voice-panel]") !== null,
            resumeShown: document.querySelector("[data-ceo-voice-resume]") !== null,
          });
        }
      },
    );
    try {
      await using screen = await render(
        <VoiceHarness transport={server.transport} on={false} micWanted={false} />,
      );
      await screen.getByRole("button", { name: "Turn voice on" }).click();
      await vi.waitFor(() => expect(server.streams).toHaveLength(1));
      // Made in the click, before the panel showed, and the session plays through that one.
      expect(made).toEqual([{ panelShown: false, resumeShown: false }]);

      made.length = 0;
      await act(() => setVisibility("hidden"));
      await act(() => setVisibility("visible"));
      await screen.getByRole("button", { name: "Resume" }).click();
      await vi.waitFor(() => expect(server.streams).toHaveLength(2));
      expect(made).toEqual([{ panelShown: true, resumeShown: true }]);
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("releases the mic when the machine ends the voice session, says so, and Try again opens a new one", async () => {
    const server = fakeVoiceServer();
    await using mic = micAfterClick();
    await using screen = await render(<VoiceHarness transport={server.transport} />);
    await mic.goLive(server);
    expect(mic.track().readyState).toBe("live");

    server.streams[0]!.end({ kind: "closed" });
    await vi.waitFor(() => expect(mic.track().readyState).toBe("ended"));
    await expect.element(screen.getByText("The machine ended this voice session.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Mic on/ })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("textbox", { name: "Type to the voice" })).toBeDisabled();
    await screen.getByRole("button", { name: "Try again" }).click();
    await vi.waitFor(() => expect(server.streams).toHaveLength(2));
  });
});
