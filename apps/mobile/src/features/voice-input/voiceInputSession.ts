import { msg } from "gt-react-native";
import {
  VOICE_RECORDING_LIMIT_SECONDS,
  VoiceInputController,
  VoiceTranscriptionError,
  runTranscriptionOperation,
  voiceInputBlocksSubmission,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputPhase,
  type VoiceInputState,
  type VoiceTranscriptionEngine,
} from "@t3tools/client-runtime/voice-input";

import { m } from "../../i18n/messages";
import { normalizeVoiceInputDecibels, VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";
import { keptVoiceRecording, type KeptRecording, type VoiceRecordings } from "./voiceRecordings";

const VOICE_METERING_INTERVAL_MS = 80;
const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly label?: string;
  /** The draft outlives its screen (a thread draft), so a restart can still offer its Retry. */
  readonly persistent?: boolean;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly commitDraft: VoiceInputControllerDependencies["commitDraft"];
};

export type VoiceInputSnapshot = {
  readonly state: VoiceInputState;
  readonly ownerKey: string | null;
  readonly label: string | null;
  readonly elapsedSeconds: number;
  readonly focusedOwners: ReadonlySet<string>;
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
  "readDraft" | "commitDraft" | "onStateChange" | "keeper" | "postProcess"
> & {
  readonly cleanup?: VoiceTranscriptCleanup | undefined;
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
  selection: VoiceDraftSnapshot["selection"],
): VoiceInputTarget {
  return {
    ownerKey,
    readDraft: () => {
      const text = readText();
      return text === null ? null : { ownerKey, text, selection };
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
  private startText: string | null = null;
  private snapshot: VoiceInputSnapshot = {
    state: IDLE_STATE,
    ownerKey: null,
    label: null,
    elapsedSeconds: 0,
    focusedOwners: new Set(),
  };
  private readonly listeners = new Set<() => void>();
  private audioLevels = SILENT_LEVELS;
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    const { recordings, cleanup } = dependencies;
    this.controller = new VoiceInputController({
      resolve: m,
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
      onStateChange: (state) => this.handleStateChange(state),
      // The controller places the transcript after the starting selection, through any edits.
      readDraft: () => this.target?.readDraft() ?? null,
      commitDraft: (text, selection) => this.target?.commitDraft(text, selection),
    });
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  get label(): string | null {
    return this.target?.label ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    if (this.snapshot.focusedOwners.has(ownerKey) === focused) return;
    const focusedOwners = new Set(this.snapshot.focusedOwners);
    if (focused) focusedOwners.add(ownerKey);
    else focusedOwners.delete(ownerKey);
    this.publish({ ...this.snapshot, focusedOwners });
  }

  cancel(ownerKey: string | null, reason?: string): void {
    if (ownerKey !== null && this.ownerKey === ownerKey) this.controller.cancel(reason);
  }

  /**
   * Transcribes the kept recording again, or records anew when none is kept. `target` is the
   * draft as its composer sees it now; without one, the text goes where the dictation started,
   * or at the end when that draft changed since.
   */
  retry(target?: VoiceInputTarget): Promise<void> {
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    const next =
      target && target.ownerKey === this.target?.ownerKey
        ? target
        : this.target && atEndIfChanged(this.target, this.startText);
    if (!next) return Promise.resolve();
    this.target = next;
    this.startText = next.readDraft()?.text ?? null;
    this.dependencies.cleanup?.prepare();
    return this.controller.retry();
  }

  start(target: VoiceInputTarget): Promise<void> {
    if (voiceInputBlocksSubmission(this.controller.currentState)) return Promise.resolve();
    this.target = target;
    this.startText = target.readDraft()?.text ?? null;
    this.dependencies.cleanup?.prepare();
    return this.controller.start();
  }

  /** Offers Retry for a recording an app exit cut off, into the draft it was dictated for. */
  offerKeptRecording(recording: KeptRecording, target: VoiceInputTarget, message: string): void {
    if (this.controller.currentState.phase !== "idle") return;
    this.target = target;
    // Its cursor from before the restart is gone, so Retry inserts at the end.
    this.startText = null;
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
        message: m(msg("Voice transcription is not available.")),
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
    this.controller.dispose();
    this.stopRecordingActivity();
    this.listeners.clear();
  }

  private handleStateChange(state: VoiceInputState): void {
    const previousPhase = this.snapshot.state.phase;
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        if (this.audioLevels.some((level) => level !== 0)) this.setAudioLevels(SILENT_LEVELS);
        elapsedSeconds = 0;
      }
    }
    this.publish({
      ...this.snapshot,
      state,
      ownerKey: this.ownerKey,
      label: this.label,
      elapsedSeconds,
    });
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

    const elapsedSeconds = Math.min(
      VOICE_RECORDING_LIMIT_SECONDS,
      Math.max(0, Math.floor(sample.durationMillis / 1_000)),
    );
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
