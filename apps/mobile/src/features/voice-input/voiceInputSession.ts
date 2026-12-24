import { translatableMessage } from "@t3tools/client-runtime/errors";
import {
  VoiceInputController,
  VoiceTranscriptionError,
  runTranscriptionOperation,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceRecordingHandler,
  type VoiceInputPhase,
  type VoiceInputState,
  type VoiceTranscriptionEngine,
} from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react-native";
import { normalizeVoiceInputDecibels, VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { resolvePendingDictationSend } from "./voiceInputPresentation";
import { keptVoiceRecording, type KeptRecording, type VoiceRecordings } from "./voiceRecordings";

const VOICE_METERING_INTERVAL_MS = 80;
const NO_SPEECH_NOTE_MS = 2_500;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly label?: string;
  /** The draft outlives its screen (a thread draft), so a restart can still offer its Retry. */
  readonly persistent?: boolean;
  /** Brings the draft being dictated into back on screen. */
  readonly open?: () => void;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly waitForDraft?: VoiceInputControllerDependencies["waitForDraft"];
  /** Editable drafts can change text during dictation, but a reset still invalidates the recording. */
  readonly readResetGeneration?: (() => number) | undefined;
  readonly commitDraft: VoiceInputControllerDependencies["commitDraft"];
  readonly recordingHandler?: VoiceRecordingHandler | null;
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly focusedOwners: ReadonlySet<string>;
  /** The owner waiting for a transcript or recording before sending. */
  readonly pendingSendOwnerKey: string | null;
  /** The draft already held text when this recording began, so its meter must not cover it. */
  readonly draftHadText: boolean;
  readonly rawAudio: boolean;
};

export type VoiceRecordingSample = {
  readonly durationMillis: number;
  readonly metering: number | undefined;
};

/**
 * Turns a final transcript into the text that goes in. Every way a recording becomes text runs it
 * once: a dictation, its Retry, and Transcribe again in Settings → Voice.
 */
export type VoiceTranscriptCleanup = {
  /** Loads what cleaning needs while the audio is still being recorded or read. */
  readonly prepare: () => void;
  /** Never rejects: on any failure it resolves with `transcript` as the engine wrote it. */
  readonly clean: (
    transcript: string,
    options: { readonly locale: string; readonly engine: VoiceTranscriptionEngine | undefined },
  ) => Promise<string>;
};

export type VoiceInputSessionDependencies = Omit<
  VoiceInputControllerDependencies,
  | "readDraft"
  | "waitForDraft"
  | "commitDraft"
  | "onDraftCommitted"
  | "onStateChange"
  | "getRecordingHandler"
  | "canStart"
  | "keeper"
  | "postProcess"
> & {
  readonly cleanup?: VoiceTranscriptCleanup | undefined;
  readonly canStart: (rawAudio: boolean) => boolean;
  /** Reads the live recorder, or null when it is not capturing. */
  readonly sampleRecording: () => VoiceRecordingSample | null;
  /** Levels change every metering tick, so they bypass React state. */
  readonly publishAudioLevels: (levels: ReadonlyArray<number>) => void;
  /** Holds the screen awake while recording; returns the release. */
  readonly keepAwake: () => () => void;
  /** Keeps each recording until its text lands, for Retry and Settings → Voice. */
  readonly recordings?: VoiceRecordings;
};

export function createVoiceInputTarget(
  ownerKey: string,
  readText: () => string | null,
  commitDraft: VoiceInputTarget["commitDraft"],
  selection: VoiceDraftSnapshot["selection"] | (() => VoiceDraftSnapshot["selection"]),
): VoiceInputTarget {
  return {
    ownerKey,
    readDraft: () => {
      const text = readText();
      if (text === null) return null;
      return {
        ownerKey,
        text,
        selection: typeof selection === "function" ? selection() : selection,
      };
    },
    commitDraft,
  };
}

/** A draft whose cursor this session cannot see inserts at the end of its current text. */
function atEndIfChanged(target: VoiceInputTarget, knownText: string | null): VoiceInputTarget {
  return {
    ...target,
    readDraft: () => {
      const draft = target.readDraft();
      if (!draft || draft.text === knownText) return draft;
      return { ...draft, selection: { start: draft.text.length, end: draft.text.length } };
    },
  };
}

/**
 * The app's single voice input: it owns the controller, the recording-only
 * side effects (keep-awake, metering) and publishes what the UI renders.
 */
export class VoiceInputSession {
  readonly controller: VoiceInputController;
  private readonly dependencies: VoiceInputSessionDependencies;
  private target: VoiceInputTarget | null = null;
  private nextTranscriptId = 0;
  private transcript: {
    id: number;
    text: string;
    rebase: NonNullable<Parameters<VoiceInputTarget["commitDraft"]>[2]>;
  } | null = null;
  /** The draft's text when the recording began. */
  private startText: string | null = null;
  /** Its reset generation then, for a draft that stays editable during dictation. */
  private startRevision: number | null = null;
  private pendingSend: {
    readonly ownerKey: string;
    readonly send: () => void;
    committed: boolean;
  } | null = null;
  private snapshot: VoiceInputSnapshot = {
    state: IDLE_STATE,
    ownerKey: null,
    label: null,
    elapsedSeconds: 0,
    focusedOwners: new Set(),
    pendingSendOwnerKey: null,
    draftHadText: false,
    rawAudio: false,
  };
  private readonly listeners = new Set<() => void>();
  private audioLevels = SILENT_LEVELS;
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    const { recordings, cleanup } = dependencies;
    this.controller = new VoiceInputController({
      ...dependencies,
      ...(recordings
        ? { keeper: recordings.keeperFor(() => this.target?.persistent === true) }
        : {}),
      ...(cleanup
        ? {
            postProcess: (transcript, { locale, engine }) =>
              cleanup.clean(transcript, { locale, engine }),
          }
        : {}),
      retryFailedRecording: true,
      canStart: () => dependencies.canStart(this.snapshot.rawAudio),
      getRecordingHandler: () => this.target?.recordingHandler ?? null,
      onStateChange: (state) => this.handleStateChange(state),
      // The controller places the transcript after the starting selection, through any edits.
      waitForDraft: (signal) => this.target?.waitForDraft?.(signal),
      readDraft: () => {
        const target = this.target;
        const draft = target?.readDraft() ?? null;
        const generation = target?.readResetGeneration?.();
        // Text typed meanwhile stays and the transcript joins it. A reset draft takes neither.
        if (generation !== undefined) return generation === this.startRevision ? draft : null;
        // This draft was not frozen when its send was queued, so never auto-send a changed one.
        if (this.pendingSend && draft?.text !== this.startText) this.pendingSend = null;
        return draft;
      },
      commitDraft: (text, selection, rebase) => {
        // Native events can outlive the hook that started the recording, including after navigation.
        if (rebase && this.target?.readResetGeneration) {
          this.transcript = { id: ++this.nextTranscriptId, text, rebase };
        }
        this.target?.commitDraft(text, selection, rebase);
      },
      onDraftCommitted: () => {
        if (this.pendingSend?.ownerKey === this.ownerKey) this.pendingSend.committed = true;
      },
    });
  }

  dictationEditFor(ownerKey: string | null) {
    const current = () =>
      ownerKey !== null &&
      this.ownerKey === ownerKey &&
      this.target?.readResetGeneration?.() === this.startRevision
        ? this.transcript
        : null;
    return {
      idFor: (value: string) => {
        const pending = current();
        return pending?.text === value ? pending.id : undefined;
      },
      rebase: (event: {
        value: string;
        selection: VoiceDraftSnapshot["selection"];
        dictationId?: number;
      }) => {
        const pending = current();
        if (!pending || !ownerKey) return;
        if (
          event.dictationId === undefined ||
          event.dictationId === pending.id ||
          pending.text !== this.target?.readDraft()?.text
        ) {
          this.transcript = null;
          return;
        }
        const result = pending.rebase(
          { ownerKey, text: event.value, selection: event.selection },
          "text" in event ? "paste" : undefined,
        );
        if (result.kind !== "commit") return;
        pending.text = result.text;
        return { value: result.text, selection: result.selection };
      },
    };
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  get label(): string | null {
    return this.target?.label ?? null;
  }

  openDraft(): void {
    this.target?.open?.();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    // A draft the user left never sends on its own; its transcript still lands in it.
    const dropsSend = !focused && this.pendingSend?.ownerKey === ownerKey;
    if (dropsSend) this.pendingSend = null;
    if (this.snapshot.focusedOwners.has(ownerKey) === focused && !dropsSend) return;
    const focusedOwners = new Set(this.snapshot.focusedOwners);
    if (focused) focusedOwners.add(ownerKey);
    else focusedOwners.delete(ownerKey);
    this.publish({
      ...this.snapshot,
      focusedOwners,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
  }

  cancel(ownerKey: string | null, reason?: string): void {
    if (ownerKey !== null && this.ownerKey === ownerKey) this.controller.cancel(reason);
  }

  // The first visible note starts the deadline. Moving between the composer and pill
  // must not restart it or announce the same result twice.
  showSilenceNote(): boolean {
    const { state } = this.snapshot;
    if (state.errorCode !== "no-speech" || this.silenceTimer !== undefined) return false;
    this.silenceTimer = setTimeout(() => {
      if (this.snapshot.state === state) this.controller.cancel();
    }, NO_SPEECH_NOTE_MS);
    return true;
  }

  /**
   * Transcribes the kept recording again, or records anew when none is kept. `target` is the
   * draft as its composer sees it now; without one, the text goes where the dictation started,
   * or at the end when that draft changed since.
   */
  retry(target?: VoiceInputTarget): Promise<void> {
    const { state } = this.snapshot;
    // A fresh raw recording needs the composer's current model and attachment limits.
    if (!this.target || this.target.recordingHandler || state.phase !== "error")
      return Promise.resolve();
    // A kept recording retries anyway, so an unreachable environment answers with an error.
    if (!state.keptRecording && !this.dependencies.canStart(false)) return Promise.resolve();
    this.prepareTarget(
      target && target.ownerKey === this.target.ownerKey
        ? { ...target, recordingHandler: null }
        : atEndIfChanged(this.target, this.startText),
    );
    return this.controller.retry();
  }

  /** Finish recording and send once the audio or transcript is in the owner's draft. */
  queueSend(ownerKey: string, send: () => void): boolean {
    const phase = this.controller.currentState.phase;
    if (
      this.ownerKey !== ownerKey ||
      this.pendingSend !== null ||
      (phase !== "recording" && phase !== "transcribing" && phase !== "post-processing")
    ) {
      return false;
    }
    this.pendingSend = { ownerKey, send, committed: false };
    this.publish({ ...this.snapshot, pendingSendOwnerKey: ownerKey });
    if (phase === "recording") void this.controller.stop();
    return true;
  }

  start(target: VoiceInputTarget): Promise<void> {
    if (!this.dependencies.canStart(Boolean(target.recordingHandler))) return Promise.resolve();
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    this.prepareTarget(target);
    return this.controller.start();
  }

  private prepareTarget(target: VoiceInputTarget): void {
    this.pendingSend = null;
    this.transcript = null;
    this.target = target;
    const draft = target.readDraft();
    this.startText = draft?.text ?? null;
    this.startRevision = target.readResetGeneration?.() ?? null;
    const rawAudio = Boolean(target.recordingHandler);
    if (!rawAudio) this.dependencies.cleanup?.prepare();
    this.publish({
      ...this.snapshot,
      rawAudio,
      draftHadText: (draft?.text.trim().length ?? 0) > 0,
    });
  }

  /** Offers Retry for a recording an app exit cut off, into the draft it was dictated for. */
  offerKeptRecording(recording: KeptRecording, target: VoiceInputTarget, message: string): void {
    if (this.controller.currentState.phase !== "idle") return;
    this.target = target;
    // Its cursor from before the restart is gone, so Retry inserts at the end.
    this.startText = null;
    this.startRevision = target.readResetGeneration?.() ?? null;
    this.controller.offerKeptRecording(keptVoiceRecording(recording), message);
  }

  /**
   * Transcribes a kept recording with today's engine, for Settings → Voice; returns the text as a
   * dictation would insert it, cleaned up.
   */
  async transcribeAgain(id: string, signal: AbortSignal): Promise<string> {
    const { recordings, cleanup } = this.dependencies;
    const recording = recordings?.get(id);
    const transcriber = this.dependencies.getTranscriber();
    if (!recordings || !recording || !transcriber) {
      throw new VoiceTranscriptionError({
        code: "unavailable",
        ...translatableMessage(msg("Voice transcription is not available.")),
      });
    }
    cleanup?.prepare();
    const heard = await runTranscriptionOperation(async () => {
      const prepared = await transcriber.prepare({ signal });
      const transcript = await prepared.transcribe(recording.uri, { signal });
      return { transcript: transcript.trim(), locale: prepared.locale, engine: prepared.engine };
    });
    const text =
      heard.transcript && cleanup
        ? (await cleanup.clean(heard.transcript, heard)).trim()
        : heard.transcript;
    recordings.transcribed(id, text);
    return text;
  }

  dispose(): void {
    clearTimeout(this.silenceTimer);
    this.pendingSend = null;
    this.controller.dispose();
    this.stopRecordingActivity();
    this.listeners.clear();
  }

  private handleStateChange(state: VoiceInputState): void {
    if (this.silenceTimer !== undefined && this.snapshot.state !== state) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = undefined;
    }
    const previousPhase = this.snapshot.state.phase;
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        if (this.audioLevels.some((level) => level !== 0)) this.setAudioLevels(SILENT_LEVELS);
        elapsedSeconds = 0;
      }
    }
    const pendingSend = this.pendingSend;
    const sendStep = pendingSend
      ? resolvePendingDictationSend({
          phase: state.phase,
          committed: pendingSend.committed,
          sameOwner: pendingSend.ownerKey === this.ownerKey,
        })
      : null;
    if (sendStep === "send" || sendStep === "clear") this.pendingSend = null;
    if (state.phase === "idle" && this.target?.recordingHandler) this.target = null;
    this.publish({
      ...this.snapshot,
      state,
      rawAudio: Boolean(this.target?.recordingHandler),
      ownerKey: this.ownerKey,
      label: this.label,
      elapsedSeconds,
      pendingSendOwnerKey: this.pendingSend?.ownerKey ?? null,
    });
    if (sendStep === "send") pendingSend?.send();
    if (state.phase === "recording" && previousPhase !== "recording") {
      this.startRecordingActivity();
    }
  }

  private startRecordingActivity(): void {
    this.releaseKeepAwake = this.dependencies.keepAwake();
    this.sampleRecording();
    this.meteringInterval = setInterval(() => this.sampleRecording(), VOICE_METERING_INTERVAL_MS);
  }

  private stopRecordingActivity(): void {
    if (this.meteringInterval !== null) clearInterval(this.meteringInterval);
    this.meteringInterval = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
  }

  private sampleRecording(): void {
    if (this.controller.currentState.phase !== "recording") return;
    const sample = this.dependencies.sampleRecording();
    if (!sample) return;

    const level = normalizeVoiceInputDecibels(sample.metering);
    if (level !== 0 || this.audioLevels.some((sample) => sample !== 0)) {
      this.setAudioLevels([...this.audioLevels.slice(1), level]);
    }

    const elapsedSeconds = Math.max(0, Math.floor(sample.durationMillis / 1_000));
    if (elapsedSeconds !== this.snapshot.elapsedSeconds) {
      this.publish({ ...this.snapshot, elapsedSeconds });
    }
  }

  private setAudioLevels(levels: ReadonlyArray<number>): void {
    this.audioLevels = levels;
    this.dependencies.publishAudioLevels(levels);
  }

  private publish(snapshot: VoiceInputSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}
