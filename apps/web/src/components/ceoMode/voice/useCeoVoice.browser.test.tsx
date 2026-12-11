import type { CeoVoiceStreamEnd, CeoVoiceTransport } from "@t3tools/client-runtime/ceo-voice";
import {
  type CeoVoiceClientEvent,
  type CeoVoiceConnectInput,
  type CeoVoiceServerEvent,
  EnvironmentId,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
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

function VoiceHarness(props: { readonly transport: CeoVoiceTransport }) {
  const voice = useCeoVoice({
    environmentId: EnvironmentId.make("environment-voice"),
    on: true,
    micWanted: true,
    onMicFailed: () => undefined,
    onTextFallback: () => undefined,
    transport: props.transport,
  });
  return (
    <CeoVoicePanel
      view={voice.view}
      paused={voice.paused}
      unheard={voice.unheard}
      micWanted
      micProblem={voice.micProblem}
      keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
      onMicToggle={() => undefined}
      onTyped={voice.typed}
      onGesture={voice.gesture}
      onRetry={voice.retry}
    />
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
  it("stops the voice session and the mic while the window is hidden, and comes back only with a gesture", async () => {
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

      // Showing the window again is no gesture: nothing reopens, so nothing bills.
      await act(() => setVisibility("visible"));
      expect(server.streams).toHaveLength(1);
      await screen.getByRole("button", { name: "Resume" }).click();
      await vi.waitFor(() => expect(server.streams).toHaveLength(2));
      expect(server.streams[1]!.input.mode).toBe("talk");
    } finally {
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
    await screen.getByRole("button", { name: "Try again" }).click();
    await vi.waitFor(() => expect(server.streams).toHaveLength(2));
  });
});
