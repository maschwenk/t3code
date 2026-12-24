import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { VoiceInputController, type VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { resetVoiceInputGlobalsForTests } from "../../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  appleLanguages: ["en-US"] as unknown,
  v2Status: { state: "ready" } as { state: string },
  v2Listener: null as ((status: { state: string }) => void) | null,
  prepareParakeetV2: vi.fn<() => Promise<void>>(),
  transcribeWithParakeetV2: vi.fn<(uri: string) => Promise<string>>(),
}));

// iOS exposes the person's ordered Language & Region list through NSUserDefaults.
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Settings: { get: (key: string) => (key === "AppleLanguages" ? mocks.appleLanguages : null) },
}));

vi.mock("../../native/parakeet", () => ({
  parakeetV2: {
    getParakeetV2Model: () => mocks.v2Status,
    addListener: (_event: string, listener: (status: { state: string }) => void) => {
      mocks.v2Listener = listener;
      return { remove: () => (mocks.v2Listener = null) };
    },
    prepareParakeetV2: mocks.prepareParakeetV2,
    transcribeWithParakeetV2: mocks.transcribeWithParakeetV2,
  },
}));

vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success({ parakeetV2English: true }) as unknown),
  };
});

vi.mock("./voiceDestination", async () => {
  const { Atom } = await import("effect/reactivity");
  return { voiceRouteAtom: Atom.make(null as unknown) };
});

vi.mock("./localVoiceTranscriber", async () => {
  const { Atom } = await import("effect/reactivity");
  return { localVoiceTranscriberAtom: Atom.make(null as unknown) };
});

import { mobilePreferencesAtom } from "../../state/preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  chooseDictationEngine,
  createParakeetV2Transcriber,
  dictationRouteAtom,
  type EnglishModelState,
} from "./dictationEngine";
import { localVoiceTranscriberAtom } from "./localVoiceTranscriber";
import { voiceRouteAtom } from "./voiceDestination";

const writable = <A>(atom: unknown) => atom as Atom.Writable<A, A>;

/** A transcriber standing in for the Mac (or Apple's engine): records which files it was handed. */
function fakeEngine(text = "From the Mac.") {
  const received: string[] = [];
  const transcriber: VoiceTranscriber = {
    prepare: async () => ({
      locale: "auto",
      transcribe: async (uri) => {
        received.push(uri);
        return text;
      },
    }),
  };
  return { transcriber, received };
}

/** Drives one dictation through the controller the composer uses, with Parakeet V2. */
function dictate(fallback: () => VoiceTranscriber | null, loadPatienceMs?: number) {
  const recorder = {
    uri: "file:///voice-recordings/one.wav",
    prepareToRecordAsync: async () => {},
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const commits: string[] = [];
  const controller = new VoiceInputController({
    recorder,
    getTranscriber: () =>
      createParakeetV2Transcriber({
        native: mocks,
        fallback,
        ...(loadPatienceMs === undefined ? {} : { loadPatienceMs }),
      }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    readDraft: () => ({
      ownerKey: "environment:thread",
      text: "",
      selection: { start: 0, end: 0 },
    }),
    commitDraft: (text) => commits.push(text),
    onStateChange: () => {},
  });
  return { controller, recorder, commits };
}

beforeEach(() => {
  resetVoiceInputGlobalsForTests();
  mocks.appleLanguages = ["en-US"];
  mocks.v2Status = { state: "ready" };
  mocks.prepareParakeetV2.mockReset().mockResolvedValue();
  mocks.transcribeWithParakeetV2.mockReset().mockResolvedValue(" Ship the fix today. ");
});

afterEach(() => {
  appAtomRegistry.reset();
});

describe("chooseDictationEngine", () => {
  it.each<{
    englishModel: EnglishModelState;
    language: string;
    hasEnvironment: boolean;
    engine: string;
  }>([
    // Max's phone today: the Mac chosen, Parakeet V2 not turned on.
    { englishModel: "off", language: "en-US", hasEnvironment: true, engine: "environment" },
    // Turned on, still downloading: the Mac keeps transcribing.
    { englishModel: "downloading", language: "en-US", hasEnvironment: true, engine: "environment" },
    // Ready: English moves to the phone without re-picking the Mac choice.
    { englishModel: "ready", language: "en-US", hasEnvironment: true, engine: "parakeet-v2" },
    { englishModel: "ready", language: "en_GB", hasEnvironment: true, engine: "parakeet-v2" },
    { englishModel: "ready", language: "en", hasEnvironment: false, engine: "parakeet-v2" },
    // Other languages keep today's engines.
    { englishModel: "ready", language: "sv-SE", hasEnvironment: true, engine: "environment" },
    { englishModel: "ready", language: "es-US", hasEnvironment: false, engine: "on-device" },
    // A model that kept ending the app while loading is set aside.
    { englishModel: "set-aside", language: "en-US", hasEnvironment: true, engine: "environment" },
    { englishModel: "missing", language: "en-US", hasEnvironment: false, engine: "on-device" },
  ])(
    "$englishModel V2, $language, environment chosen: $hasEnvironment → $engine",
    ({ engine, ...input }) => {
      expect(chooseDictationEngine(input)).toBe(engine);
    },
  );
});

describe("dictationRouteAtom", () => {
  it("moves English dictation from the Mac to Parakeet V2 when the download finishes", () => {
    const mac = fakeEngine();
    appAtomRegistry.set(writable(voiceRouteAtom), { transcriber: mac.transcriber });
    mocks.v2Status = { state: "downloading" };
    const unmount = appAtomRegistry.mount(dictationRouteAtom);
    try {
      expect(appAtomRegistry.get(dictationRouteAtom)).toEqual({
        engine: "environment",
        transcriber: mac.transcriber,
      });
      mocks.v2Listener?.({ state: "ready" });
      expect(appAtomRegistry.get(dictationRouteAtom).engine).toBe("parakeet-v2");
    } finally {
      unmount();
    }
  });

  it("keeps the Mac when the phone's first language isn't English or V2 is turned off", () => {
    const mac = fakeEngine();
    appAtomRegistry.set(writable(voiceRouteAtom), { transcriber: mac.transcriber });
    mocks.appleLanguages = ["de-DE", "en-US"];
    expect(appAtomRegistry.get(dictationRouteAtom).engine).toBe("environment");

    appAtomRegistry.reset();
    mocks.appleLanguages = ["en-US"];
    appAtomRegistry.set(writable(voiceRouteAtom), { transcriber: mac.transcriber });
    appAtomRegistry.set(
      writable(mobilePreferencesAtom),
      AsyncResult.success({ parakeetV2English: false }),
    );
    expect(appAtomRegistry.get(dictationRouteAtom).engine).toBe("environment");
  });

  it("falls back to this device's engine when no Mac is chosen", async () => {
    const apple = fakeEngine("From Apple.");
    appAtomRegistry.set(writable(localVoiceTranscriberAtom), apple.transcriber);
    mocks.prepareParakeetV2.mockRejectedValue(new Error("Core ML could not compile the encoder"));
    const route = appAtomRegistry.get(dictationRouteAtom);
    expect(route.engine).toBe("parakeet-v2");

    const transcriber = route.transcriber as VoiceTranscriber;
    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    expect(prepared.locale).toBe("en");
    expect(await prepared.transcribe("file:///voice-recordings/two.wav", { signal })).toBe(
      "From Apple.",
    );
    expect(apple.received).toEqual(["file:///voice-recordings/two.wav"]);
  });
});

describe("Parakeet V2 dictation", () => {
  it("inserts Parakeet V2's read of the whole recording and loads it while recording", async () => {
    const mac = fakeEngine();
    const dictation = dictate(() => mac.transcriber);

    await dictation.controller.start();
    expect(mocks.prepareParakeetV2).toHaveBeenCalledOnce();
    expect(dictation.controller.currentState.phase).toBe("recording");
    await dictation.controller.stop();

    expect(mocks.transcribeWithParakeetV2).toHaveBeenCalledWith("file:///voice-recordings/one.wav");
    expect(dictation.commits).toEqual(["Ship the fix today."]);
    expect(mac.received).toEqual([]);
  });

  it("keeps recording when the model fails to load, then sends that recording to the Mac", async () => {
    const mac = fakeEngine("Sent from the Mac.");
    const load = Promise.withResolvers<void>();
    mocks.prepareParakeetV2.mockReturnValue(load.promise);
    const dictation = dictate(() => mac.transcriber);

    await dictation.controller.start();
    load.reject(new Error("Not enough free memory to load Parakeet."));
    await Promise.resolve();
    expect(dictation.controller.currentState.phase).toBe("recording");
    await dictation.controller.stop();

    expect(mocks.transcribeWithParakeetV2).not.toHaveBeenCalled();
    expect(mac.received).toEqual(["file:///voice-recordings/one.wav"]);
    expect(dictation.commits).toEqual(["Sent from the Mac."]);
  });

  it("sends the recording to the Mac when Parakeet V2 fails to read it", async () => {
    const mac = fakeEngine("Sent from the Mac.");
    mocks.transcribeWithParakeetV2.mockRejectedValue(new Error("ANE inference failed"));
    const dictation = dictate(() => mac.transcriber);

    await dictation.controller.start();
    await dictation.controller.stop();

    expect(mac.received).toEqual(["file:///voice-recordings/one.wav"]);
    expect(dictation.commits).toEqual(["Sent from the Mac."]);
  });

  it("stops waiting on a load that outlasts its patience and uses the Mac", async () => {
    const mac = fakeEngine("Sent from the Mac.");
    mocks.prepareParakeetV2.mockReturnValue(new Promise(() => {}));
    const dictation = dictate(() => mac.transcriber, 20);

    await dictation.controller.start();
    await dictation.controller.stop();

    expect(mocks.transcribeWithParakeetV2).not.toHaveBeenCalled();
    expect(dictation.commits).toEqual(["Sent from the Mac."]);
  });

  it("shows Retry without inserting anything when there's nowhere to fall back to", async () => {
    mocks.transcribeWithParakeetV2.mockRejectedValue(new Error("ANE inference failed"));
    const dictation = dictate(() => null);

    await dictation.controller.start();
    await dictation.controller.stop();

    expect(dictation.commits).toEqual([]);
    expect(dictation.controller.currentState).toMatchObject({
      phase: "error",
      error: "Parakeet V2 could not read this recording.",
      errorAction: "retry",
    });
  });

  it("never hands a cancelled dictation to the Mac", async () => {
    const mac = fakeEngine();
    const reading = Promise.withResolvers<string>();
    mocks.transcribeWithParakeetV2.mockReturnValue(reading.promise);
    const dictation = dictate(() => mac.transcriber);

    await dictation.controller.start();
    const stopping = dictation.controller.stop();
    await vi.waitFor(() => expect(mocks.transcribeWithParakeetV2).toHaveBeenCalled());
    dictation.controller.cancel();
    reading.reject(new Error("cancelled"));
    await stopping;

    expect(mac.received).toEqual([]);
    expect(dictation.commits).toEqual([]);
    expect(dictation.controller.currentState.phase).toBe("idle");
  });
});
