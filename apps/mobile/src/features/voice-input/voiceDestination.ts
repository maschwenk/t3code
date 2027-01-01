import { translatableMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react-native";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  type CloudSpeechModelId,
  type CloudSpeechProvider,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  type SpeechTranscriptionOptions,
  type VoiceDictationReport,
} from "@t3tools/contracts/speech";
import {
  getEnvironmentSpeechModels,
  getCloudSpeechKeys,
  getCloudSpeechModels,
  requireCloudSpeechKey,
  transcribeCloudPcm,
  getEnvironmentSpeechStatus,
  prewarmEnvironmentSpeech,
  reportEnvironmentDictation,
  transcribeEnvironmentPcm,
  VoiceTranscriptionError,
  voiceDestinationDisconnected,
} from "@t3tools/client-runtime/voice-input";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { voiceM4aMode, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { requireOptionalNativeModule } from "expo";
import { File, Paths } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";
import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { createEnvironmentTranscriber } from "./environmentTranscriber";
import { createDictationReportQueue } from "./voiceDictationReports";
import { readVoiceGrant, writeVoiceGrant, type VoiceGrant } from "./voiceGrantStorage";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

/**
 * The phone never asks the environment to cut silence. Its silence filter kept 4.7 s of one 129 s
 * dictation and dropped the rest as quiet, while Parakeet adds no words to long silences.
 */
const PHONE_TRANSCRIPTION_OPTIONS: SpeechTranscriptionOptions = {
  ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  speechSilenceFiltering: false,
};

const UNREACHABLE_ERRORS = new Set([
  "RemoteEnvironmentAuthFetchError",
  "RemoteEnvironmentAuthTimeoutError",
  "RemoteEnvironmentAuthUndeclaredStatusError",
]);

/** Says which environment failed and how; the bare error reads only "Could not transcribe". */
function uploadFailure(error: unknown, environment: string): unknown {
  if (isVoiceTranscriptionError(error)) return error;
  const unreachable =
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    UNREACHABLE_ERRORS.has(error._tag);
  return new VoiceTranscriptionError({
    code: "transcription-failed",
    ...translatableMessage(
      unreachable
        ? msg`Could not reach ${{ environment }} to transcribe this recording.`
        : msg`${{ environment }} could not transcribe this recording.`,
    ),
    cause: error,
  });
}

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(Atom.keepAlive);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(Atom.keepAlive);
export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
});

let choiceRevision = 0;

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
/** OpenRouter has no default model, so a cloud choice without one is no choice at all. */
function cloudVoiceDestination(
  environmentId: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
): CloudDestination | null {
  if (provider === "openrouter")
    return model ? { kind: "cloud", environmentId, provider, model } : null;
  return { kind: "cloud", environmentId, provider };
}

export function chooseVoiceDestination(
  environmentId: EnvironmentId | null,
  provider?: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  choiceRevision++;
  // A failed change must not leave the old destination armed in this session.
  appAtomRegistry.set(choice, null);
  const destination: VoiceTranscriptionDestination | null =
    environmentId === null
      ? null
      : provider
        ? cloudVoiceDestination(environmentId, provider, model)
        : { kind: "environment", environmentId };
  const grant: VoiceGrant | null = destination && { id: uuidv4(), destination };
  writeVoiceGrant(grant);
  appAtomRegistry.set(choice, grant);
}

export function pendingCloudVoiceChoice(
  id: EnvironmentId,
  provider: CloudSpeechProvider,
  model?: CloudSpeechModelId,
) {
  const revision = ++choiceRevision;
  return () => {
    if (revision === choiceRevision) chooseVoiceDestination(id, provider, model);
  };
}

const native = requireOptionalNativeModule<{
  decodeRecording?: (uri: string) => Promise<Uint8Array>;
}>("T3VoiceTranscription");
export const hasEnvironmentVoiceCapture = typeof native?.decodeRecording === "function";

export function decodeRecording(uri: string) {
  if (!native?.decodeRecording)
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(msg("Update T3 Code to transcribe on an environment.")),
    });
  return native.decodeRecording(uri);
}

const voiceConnections = (
  capability: "voiceTranscription" | "cloudVoiceTranscription" | "voiceSynthesis",
) =>
  Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      const environment = get(environmentPresentations.presentationAtom(id));
      if (
        (capability !== "voiceSynthesis" && !hasEnvironmentVoiceCapture) ||
        environment?.connection.phase !== "connected" ||
        !environment.serverConfig?.environment.capabilities[capability] ||
        !sessionHasScope(
          get(environmentSession.sessionStateAtom(id)),
          AuthOrchestrationOperateScope,
        )
      )
        return null;
      return Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    }),
  );
export const voiceConnectionAtom = voiceConnections("voiceTranscription");
export const cloudVoiceConnectionAtom = voiceConnections("cloudVoiceTranscription");
export const readAloudConnectionAtom = voiceConnections("voiceSynthesis");

// React Native's XMLHttpRequest fetch follows redirects. Expo's native transport honors redirect: "error".
export function runSpeech<A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
  canSend: () => boolean = () => true,
) {
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
      Effect.flatMap((context) =>
        effect.pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
            if (signal?.aborted || !canSend())
              throw new VoiceTranscriptionError({
                code: "cancelled",
                ...translatableMessage(msg("Your transcription choice changed.")),
              });
            return expoFetch(url, { ...options, redirect: "error" });
          }),
          Effect.provide(context),
        ),
      ),
    ),
    { signal },
  );
}

/** The granted environment's connection while it can load a local speech model. */
export const voicePrewarmConnectionAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  return grant?.destination.kind === "environment"
    ? get(voiceConnectionAtom(grant.destination.environmentId))
    : null;
});

/** Loads the granted environment's model while a composer's mic is on screen. */
export function prewarmVoiceDestination(prepared: PreparedConnection, canStart: () => boolean) {
  prewarmEnvironmentSpeech(
    prepared,
    (effect) => runSpeech(effect),
    () => canStart() && appAtomRegistry.get(voicePrewarmConnectionAtom) === prepared,
  );
}

/**
 * `canSend` holds while the person's choice of environment stands. Each request goes over the
 * environment's current connection, so a reconnect mid-dictation does not lose the recording.
 */
function environmentTranscriber(
  first: PreparedConnection,
  currentConnection: () => PreparedConnection | null,
  canSend: () => boolean,
  cloud?: CloudDestination,
) {
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const environment = first.label || first.environmentId;
  const connected = () => {
    const prepared = currentConnection();
    if (prepared) return prepared;
    throw new VoiceTranscriptionError({
      code: "transcription-failed",
      ...translatableMessage(msg`${{ environment }} is not connected.`),
    });
  };
  const mode = voiceM4aMode(first.descriptor?.capabilities);
  const useM4a = mode === "decode" || (mode === "passthrough" && provider !== undefined);
  return createEnvironmentTranscriber({
    canSend,
    prepare: async (signal) => {
      const prepared = connected();
      if (provider) {
        await runSpeech(requireCloudSpeechKey(prepared, provider), signal, canSend);
        return "auto";
      }
      const status = await runSpeech(getEnvironmentSpeechStatus(prepared), signal, canSend);
      if (!status.supported)
        throw new VoiceTranscriptionError({ code: "unavailable", message: status.reason });
      if (status.state === "missing-model")
        throw new VoiceTranscriptionError({
          code: "unavailable",
          ...translatableMessage(
            msg(
              "Install a transcription model for this environment in Settings → Voice, then try again.",
            ),
          ),
        });
      return status.languages
        ? effectiveSpeechLanguage(
            {
              languages: status.languages,
              supportsLanguageDetection: status.supportsLanguageDetection ?? false,
            },
            "auto",
          )
        : "auto";
    },
    readM4a: useM4a ? (uri) => new File(uri).bytes() : undefined,
    decode: decodeRecording,
    upload: async (pcm, signal) => {
      const prepared = connected();
      try {
        const result = await runSpeech(
          provider
            ? transcribeCloudPcm(
                prepared,
                provider,
                pcm,
                PHONE_TRANSCRIPTION_OPTIONS,
                canSend,
                model,
              )
            : transcribeEnvironmentPcm(prepared, pcm, PHONE_TRANSCRIPTION_OPTIONS, canSend),
          signal,
          canSend,
        );
        return result.text;
      } catch (error) {
        throw uploadFailure(error, environment);
      }
    },
  });
}

const speechAtom = <A, E>(
  id: EnvironmentId,
  read: (prepared: PreparedConnection) => Effect.Effect<A, E, HttpClient.HttpClient>,
  connectionAtom = voiceConnectionAtom,
) =>
  Atom.make((get) => {
    const prepared = get(connectionAtom(id));
    return prepared
      ? Effect.tryPromise({
          try: (signal) => runSpeech(read(prepared), signal),
          catch: (cause) =>
            new VoiceTranscriptionError({
              code: "unavailable",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        })
      : Effect.succeed(null);
  });

export const voiceSpeechStatusAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getEnvironmentSpeechStatus),
);
export const cloudVoiceKeysAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, getCloudSpeechKeys, cloudVoiceConnectionAtom),
);
export const cloudVoiceModelsAtom = Atom.family((id: EnvironmentId | null) =>
  id === null
    ? Atom.make(Effect.succeed(null))
    : speechAtom(id, getCloudSpeechModels, cloudVoiceConnectionAtom),
);
export const voiceSpeechModelsAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared)),
);
// Fetched once for the model sheet; download progress polls the lighter list above.
export const voiceSpeechBenchmarksAtom = Atom.family((id: EnvironmentId) =>
  speechAtom(id, (prepared) => getEnvironmentSpeechModels(prepared, true)),
);

/** Names the granted environment while it is out of reach, so the mic stays and can say so. */
export const disconnectedVoiceDestinationAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences) || preferences.value.dictationEnabled === false)
    return null;
  const grant = get(voiceGrantAtom);
  if (!grant || !hasEnvironmentVoiceCapture) return null;
  const environment = get(
    environmentPresentations.presentationAtom(grant.destination.environmentId),
  );
  return environment && voiceDestinationDisconnected(environment.connection.phase)
    ? environment.entry.target.label
    : null;
});

// null selects on-device; a grant with no usable transcriber must never fall back.
export const voiceRouteAtom = Atom.make((get) => {
  const grant = get(voiceGrantAtom);
  if (!grant) return null;
  const cloud = grant.destination.kind === "cloud" ? grant.destination : undefined;
  const connectionAtom = (cloud ? cloudVoiceConnectionAtom : voiceConnectionAtom)(
    grant.destination.environmentId,
  );
  const connection = get(connectionAtom);
  const registry = get.registry;
  return {
    transcriber:
      connection &&
      environmentTranscriber(
        connection,
        () => registry.get(connectionAtom),
        () => registry.get(voiceGrantAtom) === grant,
        cloud,
      ),
  };
});

const reportsFile = () => new File(Paths.document, "voice-dictation-reports.json");
let dictationReports: ReturnType<typeof createDictationReportQueue<PreparedConnection>> | null =
  null;
// Saved on the device, so a report a dead connection held back survives an app restart.
const dictationReportQueue = () =>
  (dictationReports ??= createDictationReportQueue<PreparedConnection>({
    read: () => {
      const file = reportsFile();
      return file.exists ? file.textSync() : null;
    },
    write: (contents) => {
      const next = new File(Paths.document, "voice-dictation-reports.json.next");
      next.writeSync(contents);
      next.moveSync(reportsFile(), { overwrite: true });
    },
    connection: ({ environmentId, cloud }) =>
      appAtomRegistry.get((cloud ? cloudVoiceConnectionAtom : voiceConnectionAtom)(environmentId)),
    send: async (prepared, report) => {
      await runSpeech(reportEnvironmentDictation(prepared, report));
    },
    now: () => Date.now(),
  }));

/** Writes how a dictation ended to the chosen environment's voice log; on-device has none. */
export function reportVoiceDictation(report: VoiceDictationReport) {
  const grant = appAtomRegistry.get(voiceGrantAtom);
  if (!grant) return;
  void dictationReportQueue().add(
    {
      environmentId: grant.destination.environmentId,
      cloud: grant.destination.kind === "cloud",
    },
    report,
  );
}

/** Sends the reports a dead connection held back, to environments reachable now. */
export function flushVoiceDictationReports() {
  void dictationReportQueue().flush();
}
