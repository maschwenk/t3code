import { translatableMessage } from "@t3tools/client-runtime/errors";
import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react-native";
import { Platform, Settings } from "react-native";

import {
  parakeetV2,
  type ParakeetV2Module,
  type ParakeetV2ModelStatus,
} from "../../native/parakeet";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { localVoiceTranscriberAtom } from "./localVoiceTranscriber";
import { voiceRouteAtom } from "./voiceDestination";

/** Who reads a dictation: Parakeet V2 on this iPhone, the chosen Mac, or Apple / Ultra here. */
export type DictationEngineId = "parakeet-v2" | "environment" | "on-device";

/** Parakeet V2 as dictation sees it: "off" until the person turns it on in Settings → Voice. */
export type EnglishModelState = "off" | ParakeetV2ModelStatus["state"];

/**
 * The engine a dictation started now uses. English goes to Parakeet V2 once the person turned it
 * on and it is downloaded; every other case is today's choice: the Mac (or cloud) picked under
 * "Transcribe on", else Apple's or Ultra on this device.
 */
export function chooseDictationEngine(input: {
  readonly englishModel: EnglishModelState;
  /** BCP 47 of the language dictation expects: the first of the phone's preferred languages. */
  readonly language: string;
  /** A Mac or cloud destination is chosen in Settings → Voice. */
  readonly hasEnvironment: boolean;
}): DictationEngineId {
  if (input.englishModel === "ready" && isEnglish(input.language)) return "parakeet-v2";
  return input.hasEnvironment ? "environment" : "on-device";
}

export function isEnglish(language: string): boolean {
  return /^en(?:[-_]|$)/i.test(language);
}

/** The phone's first preferred language (Settings → General → Language & Region). */
export function preferredDictationLanguage(): string {
  if (Platform.OS !== "ios") return "";
  const languages: unknown = Settings.get("AppleLanguages");
  const first = Array.isArray(languages) ? languages[0] : undefined;
  return typeof first === "string" && first.length > 0
    ? first
    : Intl.DateTimeFormat().resolvedOptions().locale;
}

const parakeetV2StatusAtom = Atom.make((get): ParakeetV2ModelStatus => {
  if (!parakeetV2) return { state: "missing" };
  const subscription = parakeetV2.addListener("onParakeetV2Model", (status) => get.setSelf(status));
  get.addFinalizer(() => subscription.remove());
  return parakeetV2.getParakeetV2Model();
}).pipe(Atom.keepAlive);

/** Parakeet V2's download and readiness for Settings; null where the build has no V2. */
export const parakeetV2ModelAtom = Atom.make((get) =>
  parakeetV2 ? get(parakeetV2StatusAtom) : null,
);

export const englishModelAtom = Atom.make((get): EnglishModelState => {
  if (!parakeetV2) return "off";
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || preferences.value.parakeetV2English !== true) {
    return "off";
  }
  return get(parakeetV2StatusAtom).state;
});

export type DictationRoute =
  | { readonly engine: "parakeet-v2"; readonly transcriber: VoiceTranscriber }
  | { readonly engine: "environment"; readonly transcriber: VoiceTranscriber | null }
  | { readonly engine: "on-device"; readonly transcriber: VoiceTranscriber | null | "checking" };

/** What a recording falls back to when Parakeet V2 can't read it: today's route. */
function fallbackTranscriber(registry: AtomRegistry.AtomRegistry): VoiceTranscriber | null {
  const environment = registry.get(voiceRouteAtom);
  if (environment) return environment.transcriber;
  const local = registry.get(localVoiceTranscriberAtom);
  return local === "checking" ? null : local;
}

export const dictationRouteAtom = Atom.make((get): DictationRoute => {
  const environment = get(voiceRouteAtom);
  const englishModel = get(englishModelAtom);
  const engine = chooseDictationEngine({
    englishModel,
    language: englishModel === "ready" ? preferredDictationLanguage() : "",
    hasEnvironment: environment !== null,
  });
  if (engine === "parakeet-v2" && parakeetV2) {
    const registry = get.registry;
    return {
      engine,
      transcriber: createParakeetV2Transcriber({
        native: parakeetV2,
        fallback: () => fallbackTranscriber(registry),
      }),
    };
  }
  if (environment) return { engine: "environment", transcriber: environment.transcriber };
  return { engine: "on-device", transcriber: get(localVoiceTranscriberAtom) };
});

/** How long a finished recording waits for Parakeet V2 to load before it goes to the fallback. */
export const PARAKEET_V2_LOAD_PATIENCE_MS = 30_000;

/**
 * Parakeet V2 on this iPhone. The model loads while the person records; the whole recording is
 * read once it stops. If the model can't load (or hasn't within `loadPatienceMs` of the
 * recording stopping), or reading fails, the same recording goes to `fallback()`, today's route,
 * so a dictation is never lost to V2. Only English: `locale` is "en".
 */
export function createParakeetV2Transcriber(input: {
  readonly native: Pick<ParakeetV2Module, "prepareParakeetV2" | "transcribeWithParakeetV2">;
  readonly fallback: () => VoiceTranscriber | null;
  readonly loadPatienceMs?: number;
}): VoiceTranscriber {
  const patience = input.loadPatienceMs ?? PARAKEET_V2_LOAD_PATIENCE_MS;
  return {
    prepare: async ({ signal }) => {
      throwIfVoiceTranscriptionAborted(signal);
      // No `start`: a load failure must not stop the recording, only route where it goes.
      const model = input.native.prepareParakeetV2();
      void model.catch(() => {});
      return {
        locale: "en",
        // Hex's cleanup tagger reads Parakeet's text differently from Apple's. A recording that
        // goes to the Mac instead comes back from Parakeet there too.
        engine: "parakeet",
        transcribe: async (uri, { signal }) => {
          let failure: unknown;
          try {
            await withinPatience(model, patience, signal);
            const text = await input.native.transcribeWithParakeetV2(uri);
            throwIfVoiceTranscriptionAborted(signal);
            return text.trim();
          } catch (error) {
            throwIfVoiceTranscriptionAborted(signal);
            failure = error;
          }
          const fallback = input.fallback();
          if (!fallback) {
            throw new VoiceTranscriptionError({
              code: "transcription-failed",
              ...translatableMessage(msg("Parakeet V2 could not read this recording.")),
              cause: failure,
            });
          }
          const prepared = await fallback.prepare({ signal });
          return prepared.transcribe(uri, { signal });
        },
      };
    },
  };
}

/** Settles once `model` does; rejects after `patience` ms, or as cancelled when `signal` aborts. */
async function withinPatience(model: Promise<unknown>, patience: number, signal: AbortSignal) {
  throwIfVoiceTranscriptionAborted(signal);
  const stop = Promise.withResolvers<void>();
  const abort = () => stop.resolve();
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () =>
      stop.reject(
        new VoiceTranscriptionError({
          code: "preparation-failed",
          ...translatableMessage(msg("Parakeet V2 could not read this recording.")),
        }),
      ),
    patience,
  );
  try {
    await Promise.race([model, stop.promise]);
    throwIfVoiceTranscriptionAborted(signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

/**
 * Transcribes a recording file with the engine a dictation started now would use (Parakeet V2
 * for English once it is ready, else the Mac as today, else Apple or Ultra). Raw text: no cleanup.
 * For Retry and "Transcribe again" on a kept recording.
 */
export async function transcribeRecording(
  uri: string,
  options: { readonly signal: AbortSignal },
): Promise<{ readonly text: string; readonly locale: string; readonly engine: DictationEngineId }> {
  const route = await Effect.runPromise(AtomRegistry.getResult(appAtomRegistry, settledRouteAtom));
  const transcriber = route.transcriber === "checking" ? null : route.transcriber;
  if (!transcriber) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Voice transcription is not available.")),
    });
  }
  const prepared = await transcriber.prepare(options);
  const text = await prepared.transcribe(uri, options);
  return { text, locale: prepared.locale, engine: route.engine };
}

/** The route once preferences and the on-device probe have settled. */
const settledRouteAtom = Atom.make((get): AsyncResult.AsyncResult<DictationRoute> => {
  const route = get(dictationRouteAtom);
  return route.transcriber === "checking"
    ? AsyncResult.initial<DictationRoute>(true)
    : AsyncResult.success<DictationRoute>(route);
});
