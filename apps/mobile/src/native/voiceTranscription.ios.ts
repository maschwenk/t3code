import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { msg } from "gt-react-native";
import { Settings } from "react-native";
import { m } from "../i18n/messages";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";

import { parakeet, type ParakeetModule } from "./parakeet";
import type { OnDeviceVoiceEngine } from "./voiceTranscription";

interface AppleSpeechModule {
  isAppleSpeechAvailable?: () => boolean;
  prepareAppleSpeech: (locale: string) => Promise<string | null>;
  transcribeWithAppleSpeech: (uri: string, locale: string) => Promise<string>;
}

const native = requireOptionalNativeModule<AppleSpeechModule>("T3VoiceTranscription");
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

/** The user's ordered Language & Region list, then the app locale; the app ships in English only. */
function getPreferredLocales(): string[] {
  const languages: unknown = Settings.get("AppleLanguages");
  const preferred = Array.isArray(languages)
    ? languages.filter(
        (language): language is string => typeof language === "string" && language.length > 0,
      )
    : [];
  return [...new Set([...preferred, Intl.DateTimeFormat().resolvedOptions().locale])];
}

function wrapError(
  code: "preparation-failed" | "transcription-failed",
  message: string,
  cause: unknown,
): VoiceTranscriptionError {
  if (isVoiceTranscriptionError(cause)) {
    return cause;
  }

  return new VoiceTranscriptionError({ code, message, cause });
}

export async function getLocalVoiceTranscriber(
  engine: OnDeviceVoiceEngine = "system",
): Promise<VoiceTranscriber | null> {
  // Builds without Parakeet never show the choice, so a stored one cannot be changed there.
  const parakeetModule = parakeet;
  if (engine === "parakeet" && parakeetModule) {
    return { prepare: (options) => prepareParakeet(parakeetModule, options) };
  }
  const locales = getPreferredLocales();
  // Availability is a device and OS check; which languages have a model only `prepare` knows.
  if (!native?.isAppleSpeechAvailable?.()) return null;
  return { prepare: (options) => prepareVoiceTranscription(native, locales, options) };
}

/** Settles once `model` does, or as cancelled when `signal` aborts first. */
async function untilReady(model: Promise<unknown>, signal: AbortSignal): Promise<void> {
  throwIfVoiceTranscriptionAborted(signal);
  const cancelled = Promise.withResolvers<void>();
  const cancel = () => cancelled.resolve();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await Promise.race([model, cancelled.promise]);
    throwIfVoiceTranscriptionAborted(signal);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function prepareParakeet(
  native: ParakeetModule,
  { signal }: VoiceTranscriptionOptions,
): Promise<PreparedVoiceTranscription> {
  throwIfVoiceTranscriptionAborted(signal);
  const status = native.getParakeetModel();
  if (status.state !== "ready") {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message:
        status.state === "downloading"
          ? "Parakeet is still downloading. Check Settings → Voice, then try again."
          : "Download Parakeet in Settings → Voice to dictate on this device.",
    });
  }
  // Loads while the user records, as Apple's model does.
  const model = native.prepareParakeet().catch((error: unknown) => {
    throw wrapError("preparation-failed", "Parakeet could not load. Try again.", error);
  });
  void model.catch(() => {});
  return {
    // Parakeet detects the spoken language itself.
    locale: "auto",
    engine: "parakeet",
    start: async (_uri, { signal }) => {
      await untilReady(model, signal);
      return null;
    },
    transcribe: async (uri, { signal }) => {
      await untilReady(model, signal);
      try {
        const text = await native.transcribeWithParakeet(uri);
        throwIfVoiceTranscriptionAborted(signal);
        return text.trim();
      } catch (error) {
        throwIfVoiceTranscriptionAborted(signal);
        throw wrapError("transcription-failed", m(msg("Voice transcription failed.")), error);
      }
    },
  };
}

async function prepareVoiceTranscription(
  native: AppleSpeechModule,
  locales: readonly string[],
  { signal }: VoiceTranscriptionOptions,
): Promise<PreparedVoiceTranscription> {
  throwIfVoiceTranscriptionAborted(signal);
  if (!native?.isAppleSpeechAvailable?.()) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      message: m(
        msg`Voice transcription requires a supported device with ${{ platform: "iOS 26" }} or later.`,
      ),
    });
  }

  let locale = locales[0]!;
  const model = prepareLocales(native, locales, signal).then((supported) => {
    locale = supported;
  });
  // Recorder setup can fail before either consumer observes the model.
  void model.catch(() => {});

  async function ready(signal: AbortSignal) {
    await untilReady(model, signal);
    return locale;
  }
  return {
    get locale() {
      return locale;
    },
    engine: "apple",
    start: async (_uri, { signal }) => {
      await ready(signal);
      return null;
    },
    transcribe: async (uri, options) =>
      transcribeVoiceRecording(native, uri, await ready(options.signal), options),
  };
}

async function prepareLocales(
  native: AppleSpeechModule,
  locales: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  throwIfVoiceTranscriptionAborted(signal);
  let unsupported: VoiceTranscriptionError | undefined;
  for (const locale of locales) {
    try {
      return await prepareLocale(native, locale, signal);
    } catch (error) {
      if (!isVoiceTranscriptionError(error) || error.code !== "unsupported-locale") throw error;
      unsupported = error;
    }
  }
  throw unsupported!;
}

async function prepareLocale(
  native: AppleSpeechModule,
  locale: string,
  signal: AbortSignal,
): Promise<string> {
  let supportedLocale: string | null;
  try {
    supportedLocale = await native.prepareAppleSpeech(locale);
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError(
      "preparation-failed",
      m(msg("Voice transcription could not prepare this language.")),
      error,
    );
  }
  throwIfVoiceTranscriptionAborted(signal);
  if (supportedLocale === null) {
    throw new VoiceTranscriptionError({
      code: "unsupported-locale",
      message: m(msg("Voice transcription does not support any of your languages.")),
    });
  }
  return supportedLocale;
}

async function transcribeVoiceRecording(
  native: AppleSpeechModule,
  uri: string,
  locale: string,
  { signal }: VoiceTranscriptionOptions,
): Promise<string> {
  try {
    throwIfVoiceTranscriptionAborted(signal);
    const text = await native.transcribeWithAppleSpeech(uri, locale);
    throwIfVoiceTranscriptionAborted(signal);
    return text;
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError("transcription-failed", m(msg("Voice transcription failed.")), error);
  }
}
