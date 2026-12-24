import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  cleanupDictation: vi.fn<(text: string, options: unknown) => Promise<string>>(),
  preferences: { dictationStyle: undefined as string | undefined },
  projectWords: [] as ReadonlyArray<{ term: string; aliases: ReadonlyArray<string> }>,
}));

vi.mock("../../native/dictationCleanup", () => ({
  dictationCleanup: {
    cleanupDictation: mocks.cleanupDictation,
    prepareDictationCleanup: () => {},
  },
}));
vi.mock("../../state/preferences", () => ({ mobilePreferencesAtom: "preferences" }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: "presentations" },
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: string) =>
      atom === "preferences"
        ? AsyncResult.success(mocks.preferences)
        : new Map([
            [
              "environment-1",
              { serverConfig: { settings: { speechProjectCustomWords: mocks.projectWords } } },
            ],
          ]),
  },
}));

import { cleanUpDictation } from "./dictationCleanup";

afterEach(() => {
  vi.useRealTimers();
  mocks.cleanupDictation.mockReset();
  mocks.preferences.dictationStyle = undefined;
  mocks.projectWords = [];
});

describe("cleanUpDictation", () => {
  it("cleans in Polished with the environment's custom words unless another style is chosen", async () => {
    mocks.projectWords = [{ term: "TSRS", aliases: ["ts rs"] }];
    mocks.cleanupDictation.mockResolvedValue("I want to switch every app to TSRS.");
    await expect(
      cleanUpDictation("i want to switch every uh every app to ts rs", {
        language: "en",
        engine: "parakeet",
      }),
    ).resolves.toBe("I want to switch every app to TSRS.");
    expect(mocks.cleanupDictation).toHaveBeenCalledWith(
      "i want to switch every uh every app to ts rs",
      {
        style: "polished",
        language: "en",
        engine: "parakeet",
        vocabulary: [{ term: "TSRS", aliases: ["ts rs"] }],
      },
    );

    mocks.preferences.dictationStyle = "casual";
    await cleanUpDictation("hey there", { language: "auto" });
    expect(mocks.cleanupDictation).toHaveBeenLastCalledWith("hey there", {
      style: "casual",
      language: "auto",
      engine: "other",
      vocabulary: [{ term: "TSRS", aliases: ["ts rs"] }],
    });
  });

  it("never loses the dictation: a failed, empty or slow cleanup keeps the words as heard", async () => {
    mocks.cleanupDictation.mockRejectedValueOnce(new Error("Core ML failed"));
    await expect(cleanUpDictation("ship it", { language: "en" })).resolves.toBe("ship it");

    mocks.cleanupDictation.mockResolvedValueOnce("   ");
    await expect(cleanUpDictation("um", { language: "en" })).resolves.toBe("um");

    vi.useFakeTimers();
    mocks.cleanupDictation.mockReturnValueOnce(new Promise(() => {}));
    const slow = cleanUpDictation("send the notes", { language: "en" });
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(slow).resolves.toBe("send the notes");
  });
});
