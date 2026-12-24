import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../packages/client-runtime/src/voice-input/controller";
import type { ParakeetModelStatus } from "./parakeet";
import type { OnDeviceVoiceEngine } from "./voiceTranscription";

const mocks = vi.hoisted(() => ({
  isAvailable: vi.fn<() => boolean>(),
  prepare: vi.fn<(locale: string) => Promise<string | null>>(),
  transcribe: vi.fn<(uri: string, locale: string) => Promise<string>>(),
  preferredLanguages: [] as ReadonlyArray<string>,
  parakeetModel: { state: "ready" } as ParakeetModelStatus,
  prepareParakeet: vi.fn<() => Promise<void>>(),
  transcribeWithParakeet: vi.fn<(uri: string) => Promise<string>>(),
}));

vi.mock("gt-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react-native")>()),
  getNativeLocales: () => mocks.preferredLanguages,
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    isAppleSpeechAvailable: mocks.isAvailable,
    prepareAppleSpeech: mocks.prepare,
    transcribeWithAppleSpeech: mocks.transcribe,
  }),
}));

vi.mock("./parakeet", () => ({
  parakeet: {
    getParakeetModel: () => mocks.parakeetModel,
    prepareParakeet: mocks.prepareParakeet,
    transcribeWithParakeet: mocks.transcribeWithParakeet,
  },
}));

import { getLocalVoiceTranscriber } from "./voiceTranscription.ios";

function useLanguages(preferred: ReadonlyArray<string>, appLocale: string) {
  mocks.preferredLanguages = preferred;
  const resolvedOptions = Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    ...resolvedOptions,
    locale: appLocale,
  });
}

/** Prepares and transcribes one recording, resolving with the error when either step fails. */
async function transcribeOnce(
  signal = new AbortController().signal,
  engine: OnDeviceVoiceEngine = "system",
) {
  const transcriber = (await getLocalVoiceTranscriber(engine))!;
  return transcriber
    .prepare({ signal })
    .then(async (prepared) => {
      const text = await prepared.transcribe("file:///voice.m4a", { signal });
      return { text, locale: prepared.locale };
    })
    .catch((error: unknown) => error);
}

/** Drives one on-device dictation through the controller the composer uses. */
function createDictation() {
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: async () => {},
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const commits: string[] = [];
  const deleted: string[] = [];
  const ended = Promise.withResolvers<void>();
  const controller = new VoiceInputController({
    recorder,
    getTranscriber: () => ({
      prepare: async (options) => (await getLocalVoiceTranscriber())!.prepare(options),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => ({
      ownerKey: "environment:thread",
      text: "",
      selection: { start: 0, end: 0 },
      revision: 1,
    }),
    commitDraft: (text) => commits.push(text),
    onStateChange: (state) => {
      if (state.phase === "idle" || state.phase === "error") ended.resolve();
    },
  });
  return { controller, recorder, commits, deleted, ended: ended.promise };
}

beforeEach(() => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  useLanguages([], "sv-SE");
  mocks.isAvailable.mockReturnValue(true);
  mocks.prepare.mockResolvedValue("sv-SE");
  mocks.transcribe.mockResolvedValue("Hej världen.");
  mocks.parakeetModel = { state: "ready" };
  mocks.prepareParakeet.mockResolvedValue();
  mocks.transcribeWithParakeet.mockResolvedValue(" Hej världen. ");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getLocalVoiceTranscriber", () => {
  it.each([
    {
      case: "the app locale when the device list is unavailable",
      preferred: [],
      supported: ["en-US"],
      tried: ["en-US"],
    },
    {
      case: "a spoken language ahead of the English app locale",
      preferred: ["ko-KR", "en-US"],
      supported: ["ko-KR", "en-US"],
      tried: ["ko-KR"],
    },
    {
      case: "the next preferred language after an unsupported one",
      preferred: ["gsw-CH", "de-CH", "en-US"],
      supported: ["de-CH", "en-US"],
      tried: ["gsw-CH", "de-CH"],
    },
  ])("prepares $case", async ({ preferred, supported, tried }) => {
    useLanguages(preferred, "en-US");
    mocks.prepare.mockImplementation(async (candidate) => {
      if (!supported.includes(candidate)) return null;
      return candidate;
    });

    const locale = tried.at(-1)!;
    expect(await transcribeOnce()).toEqual({ text: "Hej världen.", locale });
    expect(mocks.prepare.mock.calls.map(([candidate]) => candidate)).toEqual(tried);
    expect(mocks.transcribe).toHaveBeenCalledWith("file:///voice.m4a", locale);
  });

  it("records while Apple prepares its speech model and transcribes once it is ready", async () => {
    const nativePrepare = Promise.withResolvers<string | null>();
    mocks.prepare.mockReturnValue(nativePrepare.promise);
    const dictation = createDictation();

    await dictation.controller.start();
    expect(dictation.recorder.record).toHaveBeenCalledOnce();
    expect(dictation.controller.currentState.phase).toBe("recording");

    const stopping = dictation.controller.stop();
    nativePrepare.resolve("sv-SE");
    await stopping;

    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(dictation.commits).toEqual(["Hej världen."]);
    expect(dictation.deleted).toEqual(["file:///voice.m4a"]);
  });

  it.each(["cancel"] as const)(
    "discards early audio without a late commit after %s",
    async (ending) => {
      const nativePrepare = Promise.withResolvers<string | null>();
      mocks.prepare.mockReturnValue(nativePrepare.promise);
      const dictation = createDictation();
      await dictation.controller.start();

      let finishing: Promise<void> | undefined;
      const cancelled = ending === "cancel" || ending === "cancel after stop";
      if (ending.endsWith("after stop")) finishing = dictation.controller.stop();
      if (cancelled) {
        dictation.controller.cancel();
      } else {
        nativePrepare.reject(Object.assign(new Error("download failed"), { code: "Network" }));
      }
      await finishing;
      await dictation.ended;

      const next = createDictation();
      mocks.prepare.mockResolvedValue("sv-SE");
      await next.controller.start();
      expect(next.controller.currentState.phase).toBe("recording");
      expect(dictation.deleted).toEqual(["file:///voice.m4a"]);
      expect(mocks.transcribe).not.toHaveBeenCalled();
      await next.controller.stop();
      expect(next.commits).toEqual(["Hej världen."]);
      nativePrepare.resolve("sv-SE");

      expect(dictation.commits).toEqual([]);
      expect(dictation.recorder.stop).toHaveBeenCalled();
      expect(dictation.controller.currentState).toMatchObject(
        cancelled
          ? { phase: "idle" }
          : { phase: "error", error: "Voice transcription could not prepare this language." },
      );
    },
  );
});

describe("getLocalVoiceTranscriber with Parakeet", () => {
  it("transcribes with Parakeet where Apple's speech is unavailable", async () => {
    mocks.isAvailable.mockReturnValue(false);

    expect(await transcribeOnce(undefined, "parakeet")).toEqual({
      text: "Hej världen.",
      locale: "auto",
    });
    expect(mocks.transcribeWithParakeet).toHaveBeenCalledWith("file:///voice.m4a");
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
  });

  it.each([
    { model: { state: "missing" }, message: "Download Parakeet in Settings → Voice" },
    {
      model: { state: "downloading", progress: 0.4, phase: "downloading" },
      message: "still downloading",
    },
  ] as const)(
    "points to Settings without falling back to Apple when the model is $model.state",
    async ({ model, message }) => {
      mocks.parakeetModel = model;

      expect(await transcribeOnce(undefined, "parakeet")).toMatchObject({
        code: "unavailable",
        message: expect.stringContaining(message),
      });
      expect(mocks.prepareParakeet).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    },
  );

  it.each([
    { failing: "loading", code: "preparation-failed" },
    { failing: "transcribing", code: "transcription-failed" },
  ] as const)("reports $code when Parakeet fails while $failing", async ({ failing, code }) => {
    const failure = Object.assign(new Error("Core ML failed"), { code: "ERR_UNKNOWN" });
    if (failing === "loading") mocks.prepareParakeet.mockRejectedValue(failure);
    else mocks.transcribeWithParakeet.mockRejectedValue(failure);

    expect(await transcribeOnce(undefined, "parakeet")).toMatchObject({ code, cause: failure });
  });
});
