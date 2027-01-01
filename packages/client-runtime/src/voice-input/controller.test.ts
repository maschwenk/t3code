import type { VoiceDictationReport } from "@t3tools/contracts/speech";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { RemoteEnvironmentAuthFetchError } from "../rpc/http.ts";
import {
  resetVoiceInputGlobalsForTests,
  resolveTranscriptCommit,
  resolveVoiceInputState,
  VoiceInputController,
  type KeptVoiceRecordingResult,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceRecorder,
  type VoiceRecordingKeeper,
} from "./controller.ts";
import { msg, mSource } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import { VoiceTranscriptionError, type PreparedVoiceTranscription } from "./transcription.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class TestRecorder implements VoiceRecorder {
  uri: string | null = "file:///voice.m4a";
  readonly prepareToRecordAsync = vi.fn(async () => undefined);
  readonly record = vi.fn();
  readonly stop = vi.fn(async () => undefined);
}

function preparedTranscription(
  transcribe: PreparedVoiceTranscription["transcribe"] = async () => "new text",
): PreparedVoiceTranscription {
  return { locale: "en-US", transcribe };
}

function preparedStreamingTranscription(
  finish: (options: { readonly signal: AbortSignal }) => Promise<string>,
): PreparedVoiceTranscription {
  return { ...preparedTranscription(), streaming: { finish } };
}

function draft(overrides: Partial<VoiceDraftSnapshot> = {}): VoiceDraftSnapshot {
  return {
    ownerKey: "environment:thread",
    text: "hello world",
    selection: { start: 6, end: 11 },
    ...overrides,
  };
}

function createHarness(
  overrides: Partial<VoiceInputControllerDependencies> = {},
  initialDraft = draft(),
) {
  const recorder = new TestRecorder();
  let currentDraft: VoiceDraftSnapshot | null = initialDraft;
  const commits: Array<{ text: string; selection: { start: number; end: number } }> = [];
  const deleted: string[] = [];
  const outcomes: VoiceDictationReport[] = [];
  const dependencies: VoiceInputControllerDependencies = {
    recorder,
    getTranscriber: () => ({ prepare: async () => preparedTranscription() }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => undefined,
    releaseRecording: async () => undefined,
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => currentDraft,
    commitDraft: (text, selection) => commits.push({ text, selection }),
    onStateChange: vi.fn(),
    onOutcome: (report) => outcomes.push(report),
    ...overrides,
  };
  return {
    controller: new VoiceInputController(dependencies),
    recorder,
    commits,
    deleted,
    outcomes,
    setDraft: (next: VoiceDraftSnapshot | null) => {
      currentDraft = next;
    },
  };
}

/** Moves each finished recording, as the phone's keeper does, so retries must follow the move. */
function createKeeper() {
  const recordings = new Map<
    string,
    {
      uri: string;
      readonly ownerKey: string;
      finished: boolean;
      dismissed: boolean;
      readonly results: KeptVoiceRecordingResult[];
    }
  >();
  const keeper: VoiceRecordingKeeper = {
    begin: ({ uri, ownerKey }) => {
      const id = `kept-${recordings.size + 1}`;
      recordings.set(id, { uri, ownerKey, finished: false, dismissed: false, results: [] });
      return id;
    },
    finish: async (id, { uri }) => {
      const recording = recordings.get(id)!;
      recording.finished = true;
      recording.uri = uri.replace("file:///", "file:///kept/");
      return recording.uri;
    },
    settle: (id, result) => recordings.get(id)!.results.push(result),
    dismiss: (id) => {
      recordings.get(id)!.dismissed = true;
    },
  };
  return { keeper, recordings, only: () => [...recordings.values()][0]! };
}

const uploadLost = new RemoteEnvironmentAuthFetchError({
  message:
    "Failed to fetch remote environment endpoint https://relay.example.test/api/voice/transcribe (TypeError: Network request failed).",
  cause: new TypeError("Network request failed"),
});

describe("voice input with a keeper", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it("keeps a recording whose upload failed and inserts it on Retry with the engine chosen then", async () => {
    const { keeper, only } = createKeeper();
    const failingTranscribe = vi.fn(async () => {
      throw uploadLost;
    });
    const workingTranscribe = vi.fn(async () => "recovered text");
    let transcribe: PreparedVoiceTranscription["transcribe"] = failingTranscribe;
    const harness = createHarness({
      keeper,
      getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
    });

    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      error: "Could not transcribe this recording.",
      errorAction: "retry",
      keptRecording: true,
    });
    expect(harness.deleted).toEqual([]);
    expect(only()).toMatchObject({
      uri: "file:///kept/voice.m4a",
      finished: true,
      results: [{ outcome: "failed" }],
    });
    // The report carries the network error that the generic message hides.
    expect(harness.outcomes).toMatchObject([
      {
        outcome: "failed",
        phase: "transcribing",
        recordingKept: true,
        reason: expect.stringContaining("Network request failed"),
      },
    ]);

    transcribe = workingTranscribe;
    harness.setDraft(draft({ text: "edited ", selection: { start: 7, end: 7 } }));
    await harness.controller.retry();
    expect(workingTranscribe).toHaveBeenCalledWith("file:///kept/voice.m4a", expect.anything());
    expect(harness.recorder.record).toHaveBeenCalledOnce();
    expect(harness.commits).toEqual([
      { text: "edited recovered text", selection: { start: 21, end: 21 } },
    ]);
    expect(harness.controller.currentState.phase).toBe("idle");
    expect(only().results.at(-1)).toEqual({ outcome: "inserted", text: "recovered text" });
    expect(harness.outcomes.at(-1)).toMatchObject({ outcome: "inserted", retry: true });
    expect(harness.deleted).toEqual([]);
  });

  it.each([
    {
      name: "an empty transcript",
      transcribe: async () => "  ",
      error: "No speech was detected.",
      outcome: "empty",
    },
    {
      name: "a model error",
      transcribe: async () => {
        throw new VoiceTranscriptionError({
          code: "transcription-failed",
          message: "Speech model crashed.",
        });
      },
      error: "Speech model crashed.",
      outcome: "failed",
    },
  ])("keeps the recording after $name and offers Retry", async ({ transcribe, error, outcome }) => {
    const { keeper, only } = createKeeper();
    const harness = createHarness({
      keeper,
      getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      error,
      errorAction: "retry",
      keptRecording: true,
    });
    expect(only().results).toMatchObject([{ outcome }]);
    expect(harness.deleted).toEqual([]);
  });

  it("keeps a recording whose transcription the person cancelled, and Retry still works", async () => {
    const { keeper, only } = createKeeper();
    const transcription = deferred<string>();
    const entered = deferred<AbortSignal>();
    let transcribe: PreparedVoiceTranscription["transcribe"] = (_uri, { signal }) => {
      entered.resolve(signal);
      return transcription.promise;
    };
    const harness = createHarness({
      keeper,
      getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
    });
    await harness.controller.start();
    const stopping = harness.controller.stop();
    const signal = await entered.promise;
    harness.controller.cancel();
    expect(signal.aborted).toBe(true);
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      errorAction: "retry",
      keptRecording: true,
    });
    transcription.resolve("late text");
    await stopping;
    expect(harness.commits).toEqual([]);
    expect(only()).toMatchObject({ dismissed: false, results: [{ outcome: "cancelled" }] });

    transcribe = async () => "second try";
    await harness.controller.retry();
    expect(harness.commits).toEqual([
      { text: "hello second try", selection: { start: 16, end: 16 } },
    ]);
    expect(harness.deleted).toEqual([]);
  });

  it.each([
    { end: "the app moved to the background", outcome: "interrupted" },
    { end: "live transcription failed", outcome: "failed" },
  ])("keeps what was recorded when $end", async ({ outcome }) => {
    const live = deferred<string | null>();
    const { keeper, only } = createKeeper();
    const finished = deferred<void>();
    const harness = createHarness({
      keeper: {
        ...keeper,
        finish: (id, recording) => keeper.finish(id, recording).finally(finished.resolve),
      },
      getTranscriber: () => ({
        prepare: async () => ({
          ...preparedTranscription(),
          ...(outcome === "failed" ? { start: () => live.promise } : {}),
        }),
      }),
    });
    await harness.controller.start();
    if (outcome === "interrupted") void harness.controller.appMovedToBackground();
    else live.reject(new Error("Speech quota reached."));
    await finished.promise;
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      errorAction: "retry",
      keptRecording: true,
    });
    expect(only()).toMatchObject({ uri: "file:///kept/voice.m4a", results: [{ outcome }] });
    expect(harness.recorder.stop).toHaveBeenCalled();
    expect(harness.deleted).toEqual([]);
  });

  it("still offers Retry when no transcriber is available yet", async () => {
    const { keeper } = createKeeper();
    let available = true;
    const transcribe = vi
      .fn<PreparedVoiceTranscription["transcribe"]>()
      .mockRejectedValueOnce(uploadLost)
      .mockResolvedValueOnce("back online");
    const harness = createHarness({
      keeper,
      getTranscriber: () =>
        available ? { prepare: async () => preparedTranscription(transcribe) } : null,
    });
    await harness.controller.start();
    await harness.controller.stop();
    available = false;
    await harness.controller.retry();
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      errorAction: "retry",
      keptRecording: true,
    });
    available = true;
    await harness.controller.retry();
    expect(harness.commits[0]?.text).toBe("hello back online");
  });

  it("records a new dictation from the microphone and leaves the failed one with the keeper", async () => {
    const { keeper, recordings } = createKeeper();
    const transcribe = vi
      .fn<PreparedVoiceTranscription["transcribe"]>()
      .mockRejectedValueOnce(uploadLost)
      .mockResolvedValueOnce("fresh words");
    const harness = createHarness({
      keeper,
      getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    harness.recorder.uri = "file:///second.m4a";
    await harness.controller.start();
    expect(harness.controller.currentState.phase).toBe("recording");
    await harness.controller.stop();

    expect(harness.recorder.record).toHaveBeenCalledTimes(2);
    expect(harness.commits[0]?.text).toBe("hello fresh words");
    expect([...recordings.values()]).toMatchObject([
      { uri: "file:///kept/voice.m4a", dismissed: false, results: [{ outcome: "failed" }] },
      { uri: "file:///kept/second.m4a", results: [{ outcome: "inserted" }] },
    ]);
    expect(harness.deleted).toEqual([]);
  });

  it("lets the person dismiss a kept recording or discard one still recording", async () => {
    const { keeper, recordings } = createKeeper();
    const secondFinished = deferred<void>();
    const harness = createHarness({
      keeper: {
        ...keeper,
        finish: (id, recording) =>
          keeper
            .finish(id, recording)
            .finally(() => (id === "kept-2" ? secondFinished.resolve() : undefined)),
      },
      getTranscriber: () => ({
        prepare: async () =>
          preparedTranscription(async () => {
            throw uploadLost;
          }),
      }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    harness.controller.cancel();
    expect(harness.controller.currentState.phase).toBe("idle");

    harness.recorder.uri = "file:///second.m4a";
    await harness.controller.start();
    harness.controller.cancel();
    await secondFinished.promise;
    expect(harness.controller.currentState.phase).toBe("idle");
    expect([...recordings.values()]).toMatchObject([
      { dismissed: true, results: [{ outcome: "failed" }] },
      { dismissed: true, results: [{ outcome: "cancelled" }] },
    ]);
    // The keeper decides when dismissed recordings go; the controller never deletes them.
    expect(harness.deleted).toEqual([]);
  });

  it("offers a recording kept from before a restart and inserts it on Retry", async () => {
    const { keeper } = createKeeper();
    const transcribe = vi.fn(async () => "said before the restart");
    const harness = createHarness({
      keeper,
      getTranscriber: () => ({ prepare: async () => preparedTranscription(transcribe) }),
    });
    expect(
      harness.controller.offerKeptRecording(
        {
          id: "kept-1",
          uri: "file:///kept/earlier.m4a",
          ownerKey: "environment:thread",
          recordedMs: 12_000,
        },
        "The app closed before this recording was transcribed.",
      ),
    ).toBe(true);
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      errorAction: "retry",
      keptRecording: true,
    });
    await harness.controller.retry();
    expect(transcribe).toHaveBeenCalledWith("file:///kept/earlier.m4a", expect.anything());
    expect(harness.commits[0]?.text).toBe("hello said before the restart");
    expect(harness.outcomes).toMatchObject([
      { outcome: "inserted", recordedMs: 12_000, retry: true },
    ]);
  });
});

describe("environment voice input", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it("attaches the stopped recording without sending audio to transcription or cleanup", async () => {
    const attach = vi.fn(async () => undefined);
    const getTranscriber = vi.fn(() => null);
    const postProcess = vi.fn(() => null);
    const harness = createHarness({
      getRecordingHandler: () => attach,
      recordingDurationMillis: () => 1234,
      getTranscriber,
      postProcess,
    });
    await harness.controller.start();
    expect(harness.controller.currentState.phase).toBe("recording");
    await harness.controller.stop();
    expect(attach).toHaveBeenCalledWith("file:///voice.m4a", {
      durationMillis: 1234,
      signal: expect.any(AbortSignal),
    });
    expect(getTranscriber).not.toHaveBeenCalled();
    expect(postProcess).not.toHaveBeenCalled();
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
    expect(harness.commits).toEqual([]);
    expect(harness.controller.currentState.phase).toBe("idle");

    attach.mockRejectedValueOnce(
      new VoiceTranscriptionError({
        code: "transcription-failed",
        message: "Attachment limit reached.",
      }),
    );
    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      error: "Attachment limit reached.",
      errorAction: "retry",
    });
  });

  it("commits raw audio in the background while the microphone is still releasing", async () => {
    const releasing = deferred<void>();
    const committed = deferred<void>();
    const releaseRecording = vi.fn(() => releasing.promise);
    const { controller, deleted } = createHarness({
      releaseRecording,
      getRecordingHandler: () => async () => undefined,
      onDraftCommitted: () => committed.resolve(),
    });
    await controller.start();
    const stopped = controller.stop();
    controller.appMovedToBackground();
    await committed.promise;
    expect(releaseRecording).toHaveBeenCalledOnce();
    expect(deleted).toEqual([]);
    expect(controller.currentState.phase).toBe("idle");
    const next = createHarness();
    const restarting = next.controller.start();
    expect(next.controller.currentState.phase).toBe("preparing");
    releasing.resolve();
    await stopped;
    expect(deleted).toEqual(["file:///voice.m4a"]);
    await restarting;
    expect(next.controller.currentState.phase).toBe("recording");
    await next.controller.stop();
  });

  it.each([
    ["batch audio", {}],
    ["audio a live start left to the file", { start: async () => null }],
  ])("retries failed %s without recording again, then deletes it", async (_, live) => {
    const transcribe = vi
      .fn<PreparedVoiceTranscription["transcribe"]>()
      .mockRejectedValueOnce(new Error("inference failed"))
      .mockResolvedValueOnce("recovered text");
    const harness = createHarness({
      retryFailedRecording: true,
      getTranscriber: () => ({
        prepare: async () => ({ ...preparedTranscription(transcribe), ...live }),
      }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.controller.currentState.phase).toBe("error");
    expect(harness.deleted).toEqual([]);

    harness.setDraft(draft({ text: "updated ", selection: { start: 8, end: 8 } }));
    await harness.controller.start();
    expect(transcribe.mock.calls.map(([uri]) => uri)).toEqual([
      "file:///voice.m4a",
      "file:///voice.m4a",
    ]);
    expect(harness.recorder.record).toHaveBeenCalledOnce();
    expect(harness.commits[0]?.text).toBe("updated recovered text");
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
  });

  it("deletes retained failed audio when the user cancels instead of retrying", async () => {
    const harness = createHarness({
      retryFailedRecording: true,
      getTranscriber: () => ({
        prepare: async () =>
          preparedTranscription(async () => {
            throw new Error("failed");
          }),
      }),
    });
    await harness.controller.start();
    await harness.controller.stop();
    harness.controller.cancel();
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
  });

  it("flushes capture before finishing a stream and commits once without a file", async () => {
    const events: string[] = [];
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () =>
          preparedStreamingTranscription(async () => {
            events.push("finish");
            return "new text";
          }),
      }),
    });
    harness.recorder.uri = null;
    harness.recorder.stop.mockImplementation(async () => {
      events.push("flush");
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(events).toEqual(["flush", "finish"]);
    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
  });

  it("commits the raw transcript once when cleanup is skipped", async () => {
    const started = deferred<void>();
    const processed = deferred<string>();
    const harness = createHarness({
      postProcess: async () => {
        started.resolve();
        return processed.promise;
      },
    });
    await harness.controller.start();
    const stopping = harness.controller.stop();
    await started.promise;
    expect(harness.controller.currentState.phase).toBe("post-processing");
    harness.controller.skipPostProcessing();
    await stopping;
    processed.resolve("late text");
    await processed.promise;
    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
  });

  it("falls back to the raw transcript and reports a cleanup failure", async () => {
    const onPostProcessingError = vi.fn();
    const harness = createHarness({
      postProcess: async () => {
        throw new Error("provider failed");
      },
      onPostProcessingError,
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
    expect(onPostProcessingError).toHaveBeenCalledOnce();
  });

  it("gives cleanup the engine's language and name, then inserts the cleaned text", async () => {
    const postProcess = vi.fn(async (transcript: string) => `${transcript}.`);
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () => ({ ...preparedTranscription(), engine: "parakeet" }),
      }),
      postProcess,
    });
    await harness.controller.start();
    await harness.controller.stop();
    expect(postProcess).toHaveBeenCalledWith(
      "new text",
      expect.objectContaining({ locale: "en-US", engine: "parakeet" }),
    );
    expect(harness.commits).toEqual([
      { text: "hello new text.", selection: { start: 15, end: 15 } },
    ]);
  });
});

describe("resolveTranscriptCommit", () => {
  it.each([
    ["Hello", "world", "Hello world"],
    ["Привет", "мир", "Привет мир"],
    ["Γεια", "σου", "Γεια σου"],
    ["שלום", "עולם", "שלום עולם"],
    ["코드를", "검토해 주세요", "코드를 검토해 주세요"],
    ["আগে", "কোড দেখো", "আগে কোড দেখো"],
    ["पहले", "कोड देखो", "पहले कोड देखो"],
    ["मैं ठीक हूँ।", "आप कैसे हैं", "मैं ठीक हूँ। आप कैसे हैं"],
    ["مرحبا", "كيف حالك", "مرحبا كيف حالك"],
    ["كيف حالك؟", "أنا بخير", "كيف حالك؟ أنا بخير"],
    ["你好", "世界", "你好世界"],
  ])(
    "preserves script boundaries with an autodetected language: %s + %s",
    (text, spoken, expected) => {
      const captured = draft({ text, selection: { start: text.length, end: text.length } });
      expect(resolveTranscriptCommit(captured, captured, spoken, "auto")).toMatchObject({
        kind: "commit",
        text: expected,
      });
    },
  );

  it.each([
    ["Korean", "코드를", 3, "검토해 주세요", "ko_KR", "코드를 검토해 주세요"],
    ["Cyrillic after the caret", "мир", 0, "Привет", "auto", "Привет мир"],
    ["Greek after the caret", "σου", 0, "Γεια", "auto", "Γεια σου"],
    ["Hebrew after the caret", "עולם", 0, "שלום", "auto", "שלום עולם"],
    ["Hebrew after a maqaf", "רב־", 3, "לשוני", "auto", "רב־לשוני"],
    ["Hebrew ending in a maqaf", "לשוני", 0, "רב־", "auto", "רב־לשוני"],
    ["Korean after the caret", "검토해 주세요", 0, "코드를", "auto", "코드를 검토해 주세요"],
    ["a non-ASCII word after the caret", "Änderungen", 0, "Weitere", "de_DE", "Weitere Änderungen"],
    ["Bangla after the caret", "কোডটা", 0, "আগে", "auto", "আগে কোডটা"],
    ["Hindi after the caret", "कोड देखो", 0, "पहले", "auto", "पहले कोड देखो"],
    ["Hindi after a double danda", "श्लोक॥", 6, "अगला", "hi-IN", "श्लोक॥ अगला"],
    ["Arabic after the caret", "كيف حالك", 0, "مرحبا", "auto", "مرحبا كيف حالك"],
    ["Urdu after a full stop", "ٹھیک ہے۔", 8, "آپ کیسے ہیں", "ur-PK", "ٹھیک ہے۔ آپ کیسے ہیں"],
    ["Urdu before a full stop", "ٹھیک ۔", 5, "تھا", "auto", "ٹھیک تھا۔"],
    ["Urdu full stop dictated alone", "ٹھیک ہے", 7, "۔", "auto", "ٹھیک ہے۔"],
    ["Urdu full stop before a word", "آپ کیسے ہیں", 0, "ٹھیک ہے۔", "auto", "ٹھیک ہے۔ آپ کیسے ہیں"],
    ["Arabic after a percent sign", "50٪", 3, "من الملفات", "auto", "50٪ من الملفات"],
    ["after a percent sign", "50%", 3, "of the files", "en-US", "50% of the files"],
    ["after a spaced currency symbol", "5 €", 3, "par mois", "fr-FR", "5 € par mois"],
    ["after an emoji", "👍", 2, "sounds good", "auto", "👍 sounds good"],
    ["after a shell dollar prefix", "echo 5 $", 8, "PATH", "en-US", "echo 5 $PATH"],
    ["after a closing curly quote", "He said “hi”", 12, "then", "en-US", "He said “hi” then"],
    ["period after a closing curly quote", "He said “hi”", 12, ".", "en-US", "He said “hi”."],
    ["after an opening Swedish quote", "Han sa: ”", 9, "hej", "sv-SE", "Han sa: ”hej"],
    ["after an ellipsis", "Wait…", 5, "then", "auto", "Wait… then"],
    ["before an opening curly quote", "“hi”", 0, "then", "auto", "then “hi”"],
    ["after a closing guillemet", "«bonjour»", 9, "puis", "fr-FR", "«bonjour» puis"],
    ["before an opening guillemet", "«bonjour»", 0, "puis", "auto", "puis «bonjour»"],
    ["after an opening French guillemet", "Il dit «", 8, "bonjour", "fr-FR", "Il dit « bonjour"],
    ["after an opening Danish guillemet", "Han sagde »", 11, "hej", "da-DK", "Han sagde »hej"],
    ["before a closing German quote", "„Hallo “", 7, "Welt", "de-DE", "„Hallo Welt“"],
    ["spaceless Japanese", "修正キャッシュ", 7, "テストも", "ja-JP", "修正キャッシュテストも"],
  ])(
    "inserts at a caret with the recorded language's word spacing: %s",
    (_case, text, caret, spoken, locale, expected) => {
      const captured = draft({ text, selection: { start: caret, end: caret } });
      expect(resolveTranscriptCommit(captured, captured, spoken, locale)).toMatchObject({
        kind: "commit",
        text: expected,
      });
    },
  );

  it.each([
    [
      "at the start of the selection",
      { start: 6, end: 11 },
      "hello [cite]world",
      "hello [cite]world new text",
    ],
    ["at the caret", { start: 6, end: 6 }, "hello [cite] world", "hello [cite] new text world"],
  ])("keeps text inserted %s while recording", (_, selection, current, expected) => {
    const captured = draft({ text: "hello world", selection });
    const result = resolveTranscriptCommit(
      captured,
      draft({ text: current, selection: { start: 0, end: 0 } }),
      "new text",
      "en-US",
    );
    expect(result).toMatchObject({
      kind: "commit",
      text: expected,
      selection: { start: 0, end: 0 },
    });
  });

  it("keeps the draft when its whole text was selected as dictation started", () => {
    const text = "first dictation. second dictation.";
    const captured = draft({ text, selection: { start: 0, end: text.length } });
    const result = resolveTranscriptCommit(captured, captured, "third dictation", "en-US");
    expect(result).toMatchObject({ kind: "commit" });
    expect(result.kind === "commit" && result.text).toContain(text);
    expect(result.kind === "commit" && result.text).toContain("third dictation");
  });
});

describe("VoiceInputController", () => {
  beforeEach(() => resetVoiceInputGlobalsForTests());

  it("checks support and permission before recording", async () => {
    const unsupported = createHarness({ getTranscriber: () => null });
    await unsupported.controller.start();
    expect(unsupported.controller.currentState.error).toContain("not available");
    expect(unsupported.recorder.record).not.toHaveBeenCalled();

    const reason = new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg`This device requires ${{ platform: "iOS 26" }} or later.`),
    });
    const configureRecording = vi.fn(async () => undefined);
    const unavailable = createHarness({
      configureRecording,
      getTranscriber: () => ({
        prepare: async () => {
          throw reason;
        },
      }),
    });
    await unavailable.controller.start();
    expect(unavailable.controller.currentState.error).toBe(reason.message);
    const presented = resolveVoiceInputState(unavailable.controller.currentState, (message) =>
      mSource(message, { platform: "iOS 27" }),
    );
    expect(presented.error).toBe("This device requires iOS 27 or later.");
    // Environment and web transcribers gate capture on consent checked during preparation.
    expect(configureRecording).not.toHaveBeenCalled();
    expect(unavailable.recorder.record).not.toHaveBeenCalled();

    const denied = createHarness({
      requestPermission: async () => ({ granted: false, canAskAgain: false }),
    });
    await denied.controller.start();
    expect(denied.controller.currentState.errorAction).toBe("settings");
    expect(denied.recorder.record).not.toHaveBeenCalled();
  });

  it("reports a missing microphone instead of a generic start failure", async () => {
    const missing = createHarness();
    missing.recorder.prepareToRecordAsync.mockRejectedValueOnce(
      new DOMException("No microphone found", "NotFoundError"),
    );
    await missing.controller.start();
    expect(missing.controller.currentState.phase).toBe("error");
    expect(missing.controller.currentState.error).toContain("No microphone found");
    expect(missing.controller.currentState.errorCode).toBe("microphone-missing");
    expect(missing.controller.currentState.errorAction).toBe("settings");
    expect(missing.recorder.record).not.toHaveBeenCalled();

    const generic = createHarness();
    generic.recorder.prepareToRecordAsync.mockRejectedValueOnce(new Error("device busy"));
    await generic.controller.start();
    expect(generic.controller.currentState.error).toContain("Could not start voice recording");
    expect(generic.controller.currentState.errorCode).toBe("start-failed");
    expect(generic.controller.currentState.errorAction).toBe("retry");
  });

  it("records without a duration limit and commits one final transcript", async () => {
    const harness = createHarness();
    await harness.controller.start();
    expect(harness.recorder.record).toHaveBeenCalledWith();
    await harness.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      error: null,
      url: "file:///previous-recording.m4a",
    });
    expect(harness.controller.currentState.phase).toBe("recording");

    const stopping = harness.controller.stop();
    harness.controller.handleRecorderStatus({
      isFinished: true,
      hasError: false,
      error: null,
      url: "file:///voice.m4a",
    });
    await stopping;

    expect(harness.commits).toEqual([
      { text: "hello new text", selection: { start: 14, end: 14 } },
    ]);
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
    expect(harness.outcomes).toEqual([
      {
        outcome: "inserted",
        phase: "transcribing",
        transcriptChars: 8,
        recordedMs: expect.any(Number),
        totalMs: expect.any(Number),
      },
    ]);
  });

  it.each([
    ["cancel", "cancelled by the person"],
    ["dispose", "voice input was disposed"],
    ["ownerChanged", "the draft's owner changed"],
  ] as const)(
    "queues the next recording after %s until transcription and audio cleanup settle",
    async (action, reason) => {
      const transcription = deferred<string>();
      const transcriptionEntered = deferred<AbortSignal>();
      const audioRelease = deferred<void>();
      const audioReleaseEntered = deferred<void>();
      const releaseRecording = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error("busy"))
        .mockImplementationOnce(() => {
          audioReleaseEntered.resolve(undefined);
          return audioRelease.promise;
        });
      const harness = createHarness({
        releaseRecording,
        getTranscriber: () => ({
          prepare: async () =>
            preparedTranscription((_uri, { signal }) => {
              transcriptionEntered.resolve(signal);
              return transcription.promise;
            }),
        }),
      });
      await harness.controller.start();
      const stopping = harness.controller.stop();
      const signal = await transcriptionEntered.promise;
      expect(signal.aborted).toBe(false);
      if (action === "ownerChanged") {
        harness.setDraft(draft({ ownerKey: "environment:other-thread" }));
      }
      harness.controller[action]();
      expect(signal.aborted).toBe(true);

      const prepare = vi.fn(async () => preparedTranscription());
      const next = createHarness({ getTranscriber: () => ({ prepare }) });
      const nextStart = next.controller.start();
      expect(next.controller.currentState).toEqual({
        phase: "preparing",
        error: null,
        errorAction: null,
      });
      expect(prepare).not.toHaveBeenCalled();
      expect(next.recorder.record).not.toHaveBeenCalled();

      transcription.resolve("late text");
      await audioReleaseEntered.promise;
      expect(prepare).not.toHaveBeenCalled();
      expect(next.recorder.prepareToRecordAsync).not.toHaveBeenCalled();
      audioRelease.resolve(undefined);
      await stopping;
      await nextStart;

      expect(harness.commits).toEqual([]);
      expect(harness.deleted).toEqual(["file:///voice.m4a"]);
      expect(harness.controller.currentState.phase).toBe("idle");
      // The transcript is dropped without an error on screen, so the report is its only trace.
      expect(harness.outcomes).toMatchObject([
        { outcome: "cancelled", phase: "transcribing", reason },
      ]);

      expect(next.controller.currentState.phase).toBe("recording");
      expect(prepare).toHaveBeenCalledTimes(1);
      await next.controller.interruptRecording();
    },
  );

  it("starts streaming transcription during recording and commits only after stopping", async () => {
    const transcript = deferred<string>();
    const start = vi.fn(() => transcript.promise);
    const transcribe = vi.fn(async () => "replayed audio");
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () => ({ locale: "en-US", start, transcribe }),
      }),
    });
    await harness.controller.start();
    expect(start).toHaveBeenCalledWith("file:///voice.m4a", {
      signal: expect.any(AbortSignal),
    });
    expect(harness.controller.currentState.phase).toBe("recording");
    expect(harness.commits).toEqual([]);

    const stopping = harness.controller.stop();
    transcript.resolve("opening middle and final words");
    await stopping;
    expect(harness.commits[0]?.text).toBe("hello opening middle and final words");
    expect(transcribe).not.toHaveBeenCalled();
    expect(harness.deleted).toEqual(["file:///voice.m4a"]);
  });

  it("stops recording after a live inference failure and preserves the draft for retry", async () => {
    const transcript = deferred<string>();
    const released = deferred<void>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () => ({ ...preparedTranscription(), start: () => transcript.promise }),
      }),
      deleteRecording: () => released.resolve(undefined),
    });
    await harness.controller.start();
    transcript.reject(
      new VoiceTranscriptionError({
        code: "transcription-failed",
        message: "Speech quota reached.",
      }),
    );
    await released.promise;
    expect(harness.controller.currentState).toMatchObject({
      phase: "error",
      error: "Speech quota reached.",
      errorAction: "retry",
    });
    expect(harness.recorder.stop).toHaveBeenCalled();
    expect(harness.commits).toEqual([]);
    const next = createHarness();
    await next.controller.start();
    expect(next.controller.currentState.phase).toBe("recording");
    await next.controller.interruptRecording();
  });

  it("ignores a late transcript after the draft owner changes", async () => {
    const transcription = deferred<string>();
    const transcriptionEntered = deferred<void>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async () =>
          preparedTranscription(() => {
            transcriptionEntered.resolve(undefined);
            return transcription.promise;
          }),
      }),
    });
    await harness.controller.start();
    const stopping = harness.controller.stop();
    await transcriptionEntered.promise;
    harness.setDraft(draft({ ownerKey: "environment:other-thread" }));
    transcription.resolve("late text");
    await stopping;

    expect(harness.commits).toEqual([]);
    expect(harness.controller.currentState.error).toContain("draft changed");
    expect(harness.outcomes).toMatchObject([{ outcome: "draft-changed", transcriptChars: 9 }]);
  });

  it("discards recorder errors and audio interruptions without transcribing", async () => {
    const transcribe = vi.fn(async () => "ignored");
    const preparationEntered = deferred<AbortSignal>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: async ({ signal }) => {
          preparationEntered.resolve(signal);
          return preparedTranscription(transcribe);
        },
      }),
    });
    await harness.controller.start();
    const signal = await preparationEntered.promise;
    harness.recorder.uri = "file:///reset-empty.m4a";
    await harness.controller.handleRecorderStatus({
      isFinished: true,
      hasError: true,
      error: "Audio route changed",
      url: "file:///voice.m4a",
    });

    expect(harness.commits).toEqual([]);
    expect(transcribe).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(true);
    expect(harness.controller.currentState.error).toBe("Audio route changed");
    expect(harness.deleted).toEqual(["file:///voice.m4a", "file:///reset-empty.m4a"]);
    expect(harness.outcomes).toMatchObject([
      { outcome: "interrupted", phase: "recording", reason: "Audio route changed" },
    ]);
  });

  it("cancels preparation when the app reaches the background", async () => {
    const preparation = deferred<PreparedVoiceTranscription>();
    const preparationEntered = deferred<AbortSignal>();
    const harness = createHarness({
      getTranscriber: () => ({
        prepare: ({ signal }) => {
          preparationEntered.resolve(signal);
          return preparation.promise;
        },
      }),
    });
    const starting = harness.controller.start();
    const signal = await preparationEntered.promise;
    harness.controller.appMovedToBackground();
    expect(signal.aborted).toBe(true);
    preparation.resolve(preparedTranscription());
    await starting;

    expect(harness.recorder.record).not.toHaveBeenCalled();
    expect(harness.controller.currentState.error).toContain("background");
    expect(harness.outcomes).toMatchObject([
      { outcome: "interrupted", phase: "preparing", reason: "app moved to the background" },
    ]);
  });
});
