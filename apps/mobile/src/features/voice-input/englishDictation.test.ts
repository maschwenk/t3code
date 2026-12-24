import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  cleanupDictation: vi.fn<(text: string, options: unknown) => Promise<string>>(),
  prepareDictationCleanup: vi.fn(),
  prepareParakeetV2: vi.fn<() => Promise<void>>(),
  transcribeWithParakeetV2: vi.fn<(uri: string) => Promise<string>>(),
}));

// The Swift side of Hex's cleanup and of Parakeet V2; everything above them is the app's own code.
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Settings: { get: (key: string) => (key === "AppleLanguages" ? ["en-US"] : null) },
}));
vi.mock("../../native/dictationCleanup", () => ({
  dictationCleanup: {
    cleanupDictation: mocks.cleanupDictation,
    prepareDictationCleanup: mocks.prepareDictationCleanup,
  },
}));
vi.mock("../../native/parakeet", () => ({ parakeetV2: null }));
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: "preferences" }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: "presentations" },
}));
vi.mock("../../state/atom-registry", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    appAtomRegistry: {
      get: (atom: unknown) => (atom === "preferences" ? AsyncResult.success({}) : new Map()),
    },
  };
});
vi.mock("./voiceDestination", () => ({ voiceRouteAtom: "voice-route" }));
vi.mock("./localVoiceTranscriber", () => ({ localVoiceTranscriberAtom: "local-transcriber" }));

import { dictationTranscriptCleanup } from "./dictationCleanup";
import { createParakeetV2Transcriber } from "./dictationEngine";
import { createVoiceInputTarget, VoiceInputSession } from "./voiceInputSession";
import { createTemporaryRecordingFiles } from "./voiceRecordingFiles.testing";
import { VoiceRecordings } from "./voiceRecordings";

/** Stands in for Hex's Polished cleanup: drops "um"/"uh" and a word said twice in a row. */
async function polish(text: string): Promise<string> {
  const words = text.split(/\s+/).filter((word) => word && !/^(?:um|uh),?$/i.test(word));
  const kept = words.filter(
    (word, index) => index === 0 || word.toLowerCase() !== words[index - 1]!.toLowerCase(),
  );
  const sentence = kept.join(" ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

/** The Mac: records which recordings reached it, and fails the upload when told to. */
function mac(text: string) {
  const received: string[] = [];
  let dropUploads = false;
  const transcriber: VoiceTranscriber = {
    prepare: async () => ({
      locale: "auto",
      transcribe: async (uri) => {
        received.push(uri);
        if (dropUploads) throw new Error("Network request failed");
        return text;
      },
    }),
  };
  return { transcriber, received, dropUploads: (drop: boolean) => (dropUploads = drop) };
}

/**
 * One phone, wired as the app wires it: iOS's native recorder writing a WAV into its own folder,
 * the recording store on real files, and Hex's cleanup as the session's cleanup step. `route` is
 * the engine the app picked: Parakeet V2 (falling back to the Mac) or the Mac alone.
 */
function phone(macText = "From the Mac.") {
  const files = createTemporaryRecordingFiles();
  const theMac = mac(macText);
  const v2 = createParakeetV2Transcriber({ native: mocks, fallback: () => theMac.transcriber });
  const route = { current: v2 as VoiceTranscriber };
  let recordings = 0;
  const recorder = {
    uri: null as string | null,
    prepareToRecordAsync: async () => {
      recordings += 1;
      recorder.uri = files.captureFile(`2026-12-11T15-00-0${recordings}Z.wav`);
    },
    record: vi.fn(),
    stop: async () => {
      if (recorder.uri) files.appendAudio(recorder.uri, 20_000);
    },
  };
  let ids = 0;
  const store = new VoiceRecordings(files, {
    now: () => Date.UTC(2026, 11, 11, 18),
    newId: () => `recording-${++ids}`,
  });
  store.load();
  const session = new VoiceInputSession({
    recorder,
    getTranscriber: () => route.current,
    canStart: () => true,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    sampleRecording: () => null,
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
    recordings: store,
    cleanup: dictationTranscriptCleanup,
  });
  const draft = { text: "" };
  const thread = () => ({
    ...createVoiceInputTarget(
      "environment:thread-1",
      () => draft.text,
      (text) => (draft.text = text),
      { start: draft.text.length, end: draft.text.length },
    ),
    persistent: true,
  });
  return { files, store, session, draft, thread, route, v2, theMac };
}

const CLEANED_AS_ENGLISH_FROM_PARAKEET = {
  style: "polished",
  language: "en",
  engine: "parakeet",
  vocabulary: [],
};

beforeEach(() => {
  resetVoiceInputGlobalsForTests();
  mocks.cleanupDictation.mockReset().mockImplementation(polish);
  mocks.prepareDictationCleanup.mockReset();
  mocks.prepareParakeetV2.mockReset().mockResolvedValue();
  mocks.transcribeWithParakeetV2.mockReset().mockResolvedValue("um so the the build is green");
});

const phones: Array<ReturnType<typeof phone>> = [];
afterEach(() => {
  for (const { files } of phones.splice(0)) files.cleanup();
});
function newPhone(macText?: string) {
  const created = phone(macText);
  phones.push(created);
  return created;
}

describe("English dictation on the phone", () => {
  it("goes in as Hex's cleanup of Parakeet V2's text, cleaned once, and stays listed with that text", async () => {
    const { session, store, draft, thread } = newPhone();
    await session.start(thread());
    expect(mocks.prepareDictationCleanup).toHaveBeenCalledTimes(1);
    await session.controller.stop();

    expect(draft.text).toBe("So the build is green.");
    expect(mocks.cleanupDictation).toHaveBeenCalledTimes(1);
    expect(mocks.cleanupDictation).toHaveBeenCalledWith(
      "um so the the build is green",
      CLEANED_AS_ENGLISH_FROM_PARAKEET,
    );
    expect(store.getSnapshot()).toMatchObject([
      { status: "inserted", text: "So the build is green." },
    ]);
  });

  it("goes in cleaned up when V2 can't read the recording and the Mac reads it instead", async () => {
    const { session, draft, thread, theMac, store } = newPhone("uh ship it it today");
    mocks.transcribeWithParakeetV2.mockRejectedValue(new Error("Parakeet V2 failed to load"));
    await session.start(thread());
    await session.controller.stop();

    const [recording] = store.getSnapshot();
    expect(theMac.received).toEqual([recording!.uri]);
    expect(draft.text).toBe("Ship it today.");
    // Cleaned as the English dictation it started as.
    expect(mocks.cleanupDictation).toHaveBeenCalledWith(
      "uh ship it it today",
      CLEANED_AS_ENGLISH_FROM_PARAKEET,
    );
  });

  it("keeps a recording the Mac never got, and Retry on V2 puts the cleaned text in", async () => {
    const { session, store, draft, thread, route, v2, theMac } = newPhone();
    // Parakeet V2 isn't on yet, so English goes to the Mac, whose upload drops.
    route.current = theMac.transcriber;
    theMac.dropUploads(true);
    await session.start(thread());
    await session.controller.stop();

    expect(session.controller.currentState).toMatchObject({
      phase: "error",
      errorAction: "retry",
      keptRecording: true,
    });
    const [failed] = store.getSnapshot();
    expect(failed).toMatchObject({ status: "failed", text: null });
    expect(mocks.cleanupDictation).not.toHaveBeenCalled();

    // Parakeet V2 is ready now; Retry reads the same recording with it.
    route.current = v2;
    mocks.prepareDictationCleanup.mockClear();
    await session.retry();
    expect(mocks.prepareDictationCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.transcribeWithParakeetV2).toHaveBeenCalledWith(failed!.uri);
    expect(draft.text).toBe("So the build is green.");
    expect(mocks.cleanupDictation).toHaveBeenCalledExactlyOnceWith(
      "um so the the build is green",
      CLEANED_AS_ENGLISH_FROM_PARAKEET,
    );
    expect(store.get(failed!.id)).toMatchObject({
      status: "inserted",
      text: "So the build is green.",
    });
  });

  it("gives the cleaned text when a kept recording is transcribed again from Settings", async () => {
    const { session, store, thread, route, theMac } = newPhone();
    route.current = theMac.transcriber;
    theMac.dropUploads(true);
    await session.start(thread());
    await session.controller.stop();
    const [kept] = store.getSnapshot();

    mocks.transcribeWithParakeetV2.mockResolvedValue("um the the deploy finished");
    route.current = createParakeetV2Transcriber({
      native: mocks,
      fallback: () => theMac.transcriber,
    });
    await expect(session.transcribeAgain(kept!.id, new AbortController().signal)).resolves.toBe(
      "The deploy finished.",
    );
    expect(mocks.transcribeWithParakeetV2).toHaveBeenCalledWith(kept!.uri);
    expect(mocks.cleanupDictation).toHaveBeenCalledExactlyOnceWith(
      "um the the deploy finished",
      CLEANED_AS_ENGLISH_FROM_PARAKEET,
    );
    expect(store.get(kept!.id)).toMatchObject({
      status: "transcribed",
      text: "The deploy finished.",
    });
  });

  it("goes in as the engine wrote it when cleanup fails, so nothing is lost", async () => {
    const { session, draft, thread } = newPhone();
    mocks.cleanupDictation.mockRejectedValue(new Error("Core ML failed"));
    await session.start(thread());
    await session.controller.stop();
    expect(draft.text).toBe("um so the the build is green");
  });
});
