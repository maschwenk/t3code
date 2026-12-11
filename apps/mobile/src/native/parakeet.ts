import { requireOptionalNativeModule } from "expo";

export type ParakeetModelStatus =
  | { readonly state: "missing" | "ready" }
  /** One fraction across the download and the compile for this device that follows it. */
  | {
      readonly state: "downloading";
      readonly progress: number;
      readonly phase: "downloading" | "compiling";
    };

/** Parakeet V2 can also be set aside: loading it ended the app twice in a row. */
export type ParakeetV2ModelStatus = ParakeetModelStatus | { readonly state: "set-aside" };

export type ParakeetModule = {
  getParakeetModel(): ParakeetModelStatus;
  /** Resolves false when cancelled. A second call joins the download already running. */
  downloadParakeetModel(): Promise<boolean>;
  cancelParakeetModelDownload(): void;
  deleteParakeetModel(): Promise<void>;
  prepareParakeet(): Promise<void>;
  transcribeWithParakeet(uri: string): Promise<string>;
  addListener(
    event: "onParakeetModel",
    listener: (status: ParakeetModelStatus) => void,
  ): { remove(): void };
};

/** Parakeet V2, English only: the model Hex's iPhone keyboard dictates with. */
export type ParakeetV2Module = {
  getParakeetV2Model(): ParakeetV2ModelStatus;
  /** Resolves false when cancelled. A second call joins the download already running. */
  downloadParakeetV2Model(): Promise<boolean>;
  cancelParakeetV2ModelDownload(): void;
  deleteParakeetV2Model(): Promise<void>;
  /** Clears a set-aside model so the next dictation loads it again. */
  retryParakeetV2Model(): void;
  /** Loads the model into memory; dictation starts this as the person starts recording. */
  prepareParakeetV2(): Promise<void>;
  /** The whole recording read by Parakeet V2: raw text, before any cleanup. */
  transcribeWithParakeetV2(uri: string): Promise<string>;
  addListener(
    event: "onParakeetV2Model",
    listener: (status: ParakeetV2ModelStatus) => void,
  ): { remove(): void };
};

/** Parakeet Ultra's Core ML bundle as FluidAudio downloads it from Hugging Face. */
export const PARAKEET_DOWNLOAD_BYTES = 632_000_000;

/** Parakeet V2's four Core ML models and vocabulary (FluidInference/parakeet-tdt-0.6b-v2-coreml). */
export const PARAKEET_V2_DOWNLOAD_BYTES = 464_000_000;

const native =
  requireOptionalNativeModule<Partial<ParakeetModule & ParakeetV2Module>>("T3VoiceTranscription");
const hasParakeet = (module: Partial<ParakeetModule> | null): module is ParakeetModule =>
  typeof module?.transcribeWithParakeet === "function";
const hasParakeetV2 = (module: Partial<ParakeetV2Module> | null): module is ParakeetV2Module =>
  typeof module?.transcribeWithParakeetV2 === "function";

/** Null on Android and on builds without on-device Parakeet. */
export const parakeet = hasParakeet(native) ? native : null;

/** Null on Android and on builds without Parakeet V2. */
export const parakeetV2 = hasParakeetV2(native) ? native : null;
