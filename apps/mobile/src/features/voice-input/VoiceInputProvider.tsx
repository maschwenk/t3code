import { StackActions } from "@react-navigation/native";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { AudioModule, RecordingPresets, type RecordingStatus } from "expo-audio";
import { File } from "expo-file-system";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { msg } from "gt-react-native";
import { useCallback, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { Effect } from "effect";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { makeMutable } from "react-native-reanimated";

import { m } from "../../i18n/messages";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import { isQueuedEditDraftKey } from "../../state/queued-edit-draft-key";
import { subscribeAppActive } from "../../lib/appState";
import {
  composerDraftsLoadedAtom,
  getComposerDraftSnapshot,
  setComposerDraftText,
} from "../../state/use-composer-drafts";

import {
  type MicrophoneEntry,
  microphoneOrder,
  preferredMicrophoneInput,
  rememberMicrophones,
} from "../../lib/microphonePriority";
import { createVoiceRecorder } from "../../native/voiceRecorder";
import { addLiveWordsListener, voiceCaptureContinuesInBackground } from "../../native/voiceCapture";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { getNativeShowcaseScene } from "../showcase/nativeShowcaseScene";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import { dictationRouteAtom } from "./dictationEngine";
import { createLazyVoiceRecorder } from "./lazyVoiceRecorder";
import { liveWordsStore } from "./liveWords";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { VoiceInputSession, type VoiceInputTarget } from "./voiceInputSession";
import { createVoiceRecordingPermission } from "./voiceRecordingPermission";
import {
  flushVoiceDictationReports,
  reportVoiceDictation,
  voiceRouteAtom,
} from "./voiceDestination";
import { voiceRecordingStore } from "./voiceRecordingStore";
import { RECENT_RECORDING_MS, type KeptRecording } from "./voiceRecordings";
import { dictationTranscriptCleanup } from "./dictationCleanup";
import {
  acquireAudioSession,
  activateAudioSession,
  releaseAudioSession,
} from "../../lib/audioSession";

// The native constructor expects platform-flattened options, as built by useAudioRecorder.
const { ios: IOS_RECORDING_OPTIONS, android: ANDROID_RECORDING_OPTIONS } =
  RecordingPresets.HIGH_QUALITY;
const VOICE_RECORDING_OPTIONS = {
  extension: RecordingPresets.HIGH_QUALITY.extension,
  sampleRate: RecordingPresets.HIGH_QUALITY.sampleRate,
  numberOfChannels: RecordingPresets.HIGH_QUALITY.numberOfChannels,
  bitRate: RecordingPresets.HIGH_QUALITY.bitRate,
  isMeteringEnabled: true,
  ...(Platform.OS === "ios" ? IOS_RECORDING_OPTIONS : ANDROID_RECORDING_OPTIONS),
};

function keepScreenAwake(tag: string): () => void {
  const activation = activateKeepAwakeAsync(tag);
  void activation.catch(() => {});
  // Release after activation settles, even if the recording ends immediately.
  return () => void activation.then(() => deactivateKeepAwake(tag)).catch(() => {});
}

export const deviceMicrophoneOrder = (saved?: ReadonlyArray<MicrophoneEntry>) =>
  microphoneOrder(saved, Platform.OS === "android" ? "android" : "ios");

/** A thread draft, reached through the draft store, for a Retry after the app restarted. */
function composerDraftTarget(ownerKey: string): VoiceInputTarget {
  return {
    ownerKey,
    persistent: true,
    open: () => {
      const params = isNewTaskDraftKey(ownerKey)
        ? { draft: { draftId: ownerKey } }
        : isQueuedEditDraftKey(ownerKey)
          ? null
          : parseScopedThreadKey(ownerKey);
      // A queued edit may no longer be open after a restart. Its recording is still in Voice.
      rootNavigationRef.dispatch(
        params ? StackActions.push("Thread", params) : StackActions.push("SettingsVoice"),
      );
    },
    readDraft: () => {
      const text = getComposerDraftSnapshot(ownerKey).text;
      return { ownerKey, text, selection: { start: text.length, end: text.length } };
    },
    commitDraft: (text) => setComposerDraftText(ownerKey, text),
  };
}

/** The newest recording an app exit cut off within the last day, if its thread draft remains. */
function recordingToOffer(cutOff: ReadonlyArray<KeptRecording>): KeptRecording | null {
  const now = Date.now();
  return (
    cutOff.find(
      (recording) => recording.persistent && now - recording.startedAt < RECENT_RECORDING_MS,
    ) ?? null
  );
}

const voiceInputAvailableAtom = Atom.make((get) => {
  const { transcriber } = get(dictationRouteAtom);
  return transcriber !== null && transcriber !== "checking";
});

/**
 * The app has one microphone and one dictation at a time, so the session
 * lives for the registry's lifetime rather than any screen's.
 */
export const voiceInputAtom = Atom.make((get) => {
  const registry = get.registry;
  // Mounted so the recorder can read known microphones synchronously.
  get.mount(mobilePreferencesAtom);
  const audioLevels = makeMutable<ReadonlyArray<number>>(
    Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0),
  );
  let keepAwakeSequence = 0;
  let audioToken: ReturnType<typeof acquireAudioSession> | null = null;
  let recordingMicrophoneOrder: ReadonlyArray<MicrophoneEntry> | null = null;
  const permission = createVoiceRecordingPermission(() => {
    // iOS's native recorder keeps recording in the background and with the screen locked.
    if (voiceCaptureContinuesInBackground && session.controller.currentState.phase !== "preparing")
      return;
    void session.controller.appMovedToBackground();
  });
  const recorder = createLazyVoiceRecorder({
    getDestination: () => (registry.get(voiceRouteAtom) === null ? "local" : "environment"),
    // On iOS the native recorder's WAV serves the Mac too.
    create: (destination) =>
      destination === "local" || Platform.OS === "ios"
        ? createVoiceRecorder(VOICE_RECORDING_OPTIONS)
        : new AudioModule.AudioRecorder(VOICE_RECORDING_OPTIONS),
    onStatus: (status: RecordingStatus) => {
      session.controller.handleRecorderStatus({
        isFinished: status.isFinished,
        hasError: status.hasError || status.mediaServicesDidReset === true,
        error: status.error,
        url: status.url,
      });
    },
    selectInput: (inputs) => {
      const known = recordingMicrophoneOrder;
      if (!known) return null;
      const order = rememberMicrophones(known, inputs);
      if (order !== known) {
        void runAtomCommand(registry, saveMobilePreferences, {
          transform: (current) => ({
            microphones: rememberMicrophones(deviceMicrophoneOrder(current.microphones), inputs),
          }),
        });
      }
      return preferredMicrophoneInput(inputs, order);
    },
  });
  const session: VoiceInputSession = new VoiceInputSession({
    recorder,
    getTranscriber: () => {
      const { transcriber } = registry.get(dictationRouteAtom);
      return transcriber === "checking" ? null : transcriber;
    },
    requestPermission: permission.requestPermission,
    configureRecording: async () => {
      const token = acquireAudioSession("recording");
      audioToken = token;
      try {
        const current = registry.get(mobilePreferencesAtom);
        const preferences = AsyncResult.isSuccess(current)
          ? current.value
          : await Effect.runPromise(
              AtomRegistry.getResult(registry, mobilePreferencesAtom).pipe(
                Effect.orElseSucceed(() => null),
              ),
            );
        recordingMicrophoneOrder = preferences
          ? deviceMicrophoneOrder(preferences.microphones)
          : null;
        const builtInMicFirst =
          Platform.OS === "ios" && recordingMicrophoneOrder?.[0]?.kind === "builtIn";
        await activateAudioSession(token, { allowBluetoothRecording: !builtInMicFirst });
      } catch (error) {
        await releaseAudioSession(token).catch(() => {});
        throw error;
      }
    },
    releaseRecording: async () => {
      if (audioToken) await releaseAudioSession(audioToken);
      audioToken = null;
    },
    deleteRecording: (uri) => new File(uri).delete(),
    sampleRecording: () => {
      const status = recorder.getStatus();
      return status?.isRecording
        ? { durationMillis: status.durationMillis, metering: status.metering }
        : null;
    },
    publishAudioLevels: (levels) => audioLevels.set(levels),
    keepAwake: () => keepScreenAwake(`voice-input:${++keepAwakeSequence}`),
    // Every engine's final text, on the phone or from an environment, goes in cleaned up.
    cleanup: dictationTranscriptCleanup,
    onOutcome: reportVoiceDictation,
    recordings: voiceRecordingStore,
  });
  // A dictation keeps its recording through route changes: the transcriber it started with
  // follows reconnects, and a changed choice fails its upload into a kept recording with Retry.
  get.subscribe(voiceRouteAtom, flushVoiceDictationReports);
  const stopFlushingOnForeground = subscribeAppActive(flushVoiceDictationReports);
  flushVoiceDictationReports();

  // Restored drafts merge under ones already in memory, so a Retry waits for them to load.
  let toOffer = recordingToOffer(voiceRecordingStore.load());
  const offerCutOffRecording = () => {
    if (!toOffer || !registry.get(composerDraftsLoadedAtom)) return;
    const recording = toOffer;
    toOffer = null;
    session.offerKeptRecording(
      recording,
      composerDraftTarget(recording.ownerKey),
      m(msg("The app closed before this recording was transcribed.")),
    );
  };
  get.subscribe(composerDraftsLoadedAtom, offerCutOffRecording);
  offerCutOffRecording();

  // Freeze the last preview during transcription. Only the active recording can change it.
  const liveWords = addLiveWordsListener((words) => {
    if (session.controller.currentState.phase === "recording" && words.uri === recorder.uri)
      liveWordsStore.set({ settled: words.settled, tentative: words.tentative });
  });
  const clearLiveWords = session.subscribe(() => {
    liveWordsStore.onPhase(session.getSnapshot().state.phase);
  });

  get.addFinalizer(() => {
    liveWords?.remove();
    clearLiveWords();
    stopFlushingOnForeground();
    permission.dispose();
    session.dispose();
    recorder.release();
  });
  return { session, audioLevels };
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:voice-input"));

export function useGlobalVoiceInput() {
  const { session, audioLevels } = useAtomValue(voiceInputAtom);
  const isTranscriberAvailable = useAtomValue(voiceInputAvailableAtom);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  return {
    ...snapshot,
    ownerFocused: snapshot.ownerKey !== null && snapshot.focusedOwners.has(snapshot.ownerKey),
    isAvailable: isTranscriberAvailable || getNativeShowcaseScene() !== null,
    audioLevels,
    isBusy: voiceInputBlocksSubmission(snapshot.state),
    session,
    stop: () => session.controller.stop(),
    cancel: useCallback(() => {
      if (snapshot.state.phase === "error" && session.getSnapshot().state !== snapshot.state)
        return;
      session.cancel(snapshot.ownerKey);
    }, [session, snapshot.ownerKey, snapshot.state]),
  };
}
