import { requireOptionalNativeModule } from "expo";

import type { DictationStyle } from "../lib/dictationStyle";

/** The speech engine that wrote a transcript; Hex's cleanup tagger reads each one differently. */
export type DictationCleanupEngine = "parakeet" | "apple" | "other";

export type CleanupModelStatus =
  | { readonly state: "missing" | "ready" }
  /** One fraction across the download and the compile for this device that follows it. */
  | {
      readonly state: "downloading";
      readonly progress: number;
      readonly phase: "downloading" | "compiling";
    };

export type DictationCleanupModule = {
  cleanupDictation(
    text: string,
    options: {
      readonly style: DictationStyle;
      /** BCP 47, or "auto" when the speech engine detected the language itself. */
      readonly language: string;
      readonly vocabulary: ReadonlyArray<{
        readonly term: string;
        readonly aliases: ReadonlyArray<string>;
      }>;
      readonly engine: DictationCleanupEngine;
    },
  ): Promise<string>;
  /** Loads the downloaded cleanup model in the background; does nothing without one. */
  prepareDictationCleanup(): void;
  getCleanupModel(): CleanupModelStatus;
  /** Resolves false when cancelled. A second call joins the download already running. */
  downloadCleanupModel(): Promise<boolean>;
  cancelCleanupModelDownload(): void;
  deleteCleanupModel(): Promise<void>;
  addListener(
    event: "onCleanupModel",
    listener: (status: CleanupModelStatus) => void,
  ): { remove(): void };
};

/** Hex's cleanup tagger release asset (`HexCleanupTagger-3-macos.zip`), checked by SHA-256 on the phone. */
export const CLEANUP_MODEL_DOWNLOAD_BYTES = 30_444_561;

const native = requireOptionalNativeModule<Partial<DictationCleanupModule>>("T3VoiceTranscription");
const hasCleanup = (
  module: Partial<DictationCleanupModule> | null,
): module is DictationCleanupModule => typeof module?.cleanupDictation === "function";

/** Null on Android and on builds without Hex's cleanup. */
export const dictationCleanup = hasCleanup(native) ? native : null;
