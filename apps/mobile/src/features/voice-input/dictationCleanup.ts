import type { VoiceTranscriptionEngine } from "@t3tools/client-runtime/voice-input";
import type { SpeechCustomWords } from "@t3tools/contracts/speech";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { DEFAULT_DICTATION_STYLE, type DictationStyle } from "../../lib/dictationStyle";
import { dictationCleanup } from "../../native/dictationCleanup";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { mobilePreferencesAtom } from "../../state/preferences";
import type { VoiceTranscriptCleanup } from "./voiceInputSession";

/** Longest a dictation waits for cleanup before it goes in as the engine wrote it. */
const CLEANUP_TIMEOUT_MS = 4_000;

/**
 * The voice session's cleanup: every dictation, Retry and Transcribe again goes in through
 * `cleanUpDictation`. Undefined on Android and on builds without Hex's cleanup, where text goes
 * in as the engine wrote it.
 */
export const dictationTranscriptCleanup: VoiceTranscriptCleanup | undefined = dictationCleanup
  ? {
      prepare: prepareDictationCleanup,
      clean: (transcript, { locale, engine }) =>
        cleanUpDictation(transcript, { language: locale, engine }),
    }
  : undefined;

/**
 * The text a final transcript goes into the composer as: Hex's cleanup in the Settings → Voice
 * style, with the environments' custom words. Never rejects: without the native module, after a
 * failure, or past the timeout it resolves with `transcript` as the engine wrote it.
 */
export async function cleanUpDictation(
  transcript: string,
  options: {
    /** BCP 47 ("en", "en-US"), or "auto" when the engine detected the language itself. */
    readonly language: string;
    readonly engine?: VoiceTranscriptionEngine | undefined;
    /** Defaults to the Settings → Voice choice. */
    readonly style?: DictationStyle;
  },
): Promise<string> {
  const native = dictationCleanup;
  if (!native || transcript.trim().length === 0) return transcript;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cleaned = await Promise.race([
      native.cleanupDictation(transcript, {
        style: options.style ?? dictationStyle(),
        language: options.language || "auto",
        vocabulary: dictationVocabulary(),
        engine: options.engine ?? "other",
      }),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(transcript), CLEANUP_TIMEOUT_MS);
      }),
    ]);
    // Cleanup that leaves nothing would lose the dictation.
    return cleaned.trim().length > 0 ? cleaned : transcript;
  } catch {
    return transcript;
  } finally {
    clearTimeout(timer);
  }
}

/** Loads the cleanup model while the audio is recorded or read, so its cleanup finds it ready. */
function prepareDictationCleanup(): void {
  try {
    dictationCleanup?.prepareDictationCleanup();
  } catch {}
}

function dictationStyle(): DictationStyle {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return (
    (AsyncResult.isSuccess(preferences) ? preferences.value.dictationStyle : undefined) ??
    DEFAULT_DICTATION_STYLE
  );
}

/**
 * Every connected environment's custom words (its server settings' project words, without
 * per-project overrides), first spelling first, at most 100. A desktop's personal words stay in
 * that desktop's own settings, so the phone never sees them.
 */
function dictationVocabulary(): SpeechCustomWords {
  const words = [
    ...appAtomRegistry.get(environmentPresentations.presentationsAtom).values(),
  ].flatMap((presentation) => presentation.serverConfig?.settings.speechProjectCustomWords ?? []);
  return resolveSpeechVocabulary({ personal: [], project: words }).speechCustomWords;
}
