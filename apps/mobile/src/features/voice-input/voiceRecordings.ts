import type {
  KeptVoiceRecording,
  KeptVoiceRecordingResult,
} from "@t3tools/client-runtime/voice-input";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Recordings whose text landed, or that the person dismissed, stay this long and ten at most. */
export const RECENT_RECORDING_MS = 24 * 60 * 60_000;
export const RECENT_RECORDING_LIMIT = 10;
/** A recording whose text never landed waits this long for a Retry before it is deleted. */
export const UNRESOLVED_RECORDING_MS = 7 * 24 * 60 * 60_000;

const RecordingStatus = Schema.Literals([
  "recording",
  "transcribing",
  /** The app closed while it recorded or transcribed. */
  "closed",
  /** Transcribed again from Settings; the text is there to copy. */
  "transcribed",
  "inserted",
  "failed",
  "empty",
  "draft-unavailable",
  "cancelled",
  "interrupted",
]);
export type RecordingStatus = typeof RecordingStatus.Type;

const KeptRecording = Schema.Struct({
  id: Schema.String,
  uri: Schema.String,
  ownerKey: Schema.String,
  /** Its draft outlives the screen it was dictated on, so a restart can still offer Retry there. */
  persistent: Schema.Boolean,
  startedAt: Schema.Number,
  recordedMs: Schema.NullOr(Schema.Number),
  status: RecordingStatus,
  message: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  /** When its text landed or the person dismissed it; until then it is never aged out early. */
  resolvedAt: Schema.NullOr(Schema.Number),
});
export type KeptRecording = typeof KeptRecording.Type;

const decodeIndex = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const decodeRecording = Schema.decodeUnknownOption(KeptRecording);

export type VoiceRecordingFiles = {
  readonly readIndex: () => string | null;
  readonly writeIndex: (contents: string) => void;
  /** Moves a finished recording out of storage the system may purge; returns where it now is. */
  readonly keep: (uri: string, id: string) => string;
  readonly exists: (uri: string) => boolean;
  readonly remove: (uri: string) => void;
  /** The files in the keeper's own folder, for any the index lost track of. */
  readonly list: () => ReadonlyArray<{ readonly uri: string; readonly modifiedAt: number | null }>;
  /**
   * Makes a capture an app exit cut short whole (its header can trail the audio by one buffer)
   * and resolves its length in milliseconds. Rejects for a file the native recorder didn't write.
   */
  readonly finalize?: (uri: string) => Promise<number>;
};

const ACTIVE: ReadonlySet<RecordingStatus> = new Set(["recording", "transcribing"]);

/**
 * Every dictation's recording, from the moment capture starts until its text lands or the person
 * dismisses it, then a while longer so a bad transcript can be transcribed again.
 */
export class VoiceRecordings {
  private readonly files: VoiceRecordingFiles;
  private readonly now: () => number;
  private readonly newId: () => string;
  private recordings: KeptRecording[] = [];
  private loaded = false;
  private snapshot: ReadonlyArray<KeptRecording> = [];
  private readonly listeners = new Set<() => void>();

  constructor(
    files: VoiceRecordingFiles,
    options: { readonly now: () => number; readonly newId: () => string },
  ) {
    this.files = files;
    this.now = options.now;
    this.newId = options.newId;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Newest first. */
  readonly getSnapshot = (): ReadonlyArray<KeptRecording> => this.snapshot;

  get(id: string): KeptRecording | undefined {
    this.load();
    return this.recordings.find((recording) => recording.id === id);
  }

  /**
   * Reads the saved list once. Returns the recordings an app exit cut off, so the app can offer
   * them again; they read as "closed" from then on.
   */
  load(): ReadonlyArray<KeptRecording> {
    if (this.loaded) return [];
    this.loaded = true;
    const now = this.now();
    const saved = Option.getOrElse(
      Option.flatMap(Option.fromNullishOr(this.readIndex()), decodeIndex),
      () => [],
    );
    const closed: KeptRecording[] = [];
    for (const item of saved) {
      const recording = Option.getOrUndefined(decodeRecording(item));
      if (!recording || !this.files.exists(recording.uri)) continue;
      if (ACTIVE.has(recording.status)) {
        const cutOff = {
          ...recording,
          uri: this.keepFile(recording.uri, recording.id),
          status: "closed" as const,
        };
        this.recordings.push(cutOff);
        closed.push(cutOff);
        this.repair(cutOff);
      } else {
        this.recordings.push(recording);
      }
    }
    // An exit between moving a file and saving the list leaves a file nothing names.
    const named = new Set(this.recordings.map((recording) => recording.uri));
    for (const file of this.listFiles()) {
      if (named.has(file.uri)) continue;
      if (file.modifiedAt !== null && now - file.modifiedAt > UNRESOLVED_RECORDING_MS) {
        this.removeFile(file.uri);
        continue;
      }
      this.recordings.push({
        id: this.newId(),
        uri: file.uri,
        ownerKey: "",
        persistent: false,
        startedAt: file.modifiedAt ?? now,
        recordedMs: null,
        status: "closed",
        message: null,
        text: null,
        resolvedAt: null,
      });
    }
    this.save();
    const kept = new Set(this.recordings.map((recording) => recording.id));
    return closed.filter((recording) => kept.has(recording.id));
  }

  /** Capture is about to write `uri`; returns the recording's id. */
  begin(recording: {
    readonly uri: string;
    readonly ownerKey: string;
    readonly persistent: boolean;
  }): string {
    this.load();
    const id = this.newId();
    this.recordings.push({
      ...recording,
      id,
      startedAt: this.now(),
      recordedMs: null,
      status: "recording",
      message: null,
      text: null,
      resolvedAt: null,
    });
    this.save();
    return id;
  }

  /** Capture ended; moves the file somewhere lasting and returns where it now is. */
  async finish(
    id: string,
    capture: { readonly uri: string; readonly recordedMs: number | null },
  ): Promise<string> {
    if (!this.get(id)) return capture.uri;
    const uri = this.keepFile(capture.uri, id);
    this.update(id, (recording) => ({
      ...recording,
      uri,
      recordedMs:
        capture.recordedMs === null ? recording.recordedMs : Math.round(capture.recordedMs),
      status: recording.status === "recording" ? "transcribing" : recording.status,
    }));
    return uri;
  }

  settle(id: string, result: KeptVoiceRecordingResult): void {
    this.update(id, (recording) => ({
      ...recording,
      status: result.outcome,
      message: result.message ?? null,
      text: result.text?.trim() ? result.text : recording.text,
      resolvedAt:
        result.outcome === "inserted" ? (recording.resolvedAt ?? this.now()) : recording.resolvedAt,
    }));
  }

  dismiss(id: string): void {
    this.update(id, (recording) => ({
      ...recording,
      resolvedAt: recording.resolvedAt ?? this.now(),
    }));
  }

  /** The text of a recording transcribed again from Settings, which the person can now copy. */
  transcribed(id: string, text: string): void {
    this.update(id, (recording) => ({
      ...recording,
      status: text.trim() ? "transcribed" : "empty",
      message: null,
      text: text.trim() ? text : recording.text,
      resolvedAt: text.trim() ? (recording.resolvedAt ?? this.now()) : recording.resolvedAt,
    }));
  }

  remove(id: string): void {
    const recording = this.get(id);
    if (!recording) return;
    this.removeFile(recording.uri);
    this.recordings = this.recordings.filter((candidate) => candidate.id !== id);
    this.save();
  }

  /** As the controller's keeper; `persistent` is read when each recording begins. */
  keeperFor(persistent: () => boolean) {
    return {
      begin: (recording: { readonly uri: string; readonly ownerKey: string }) =>
        this.begin({ ...recording, persistent: persistent() }),
      finish: (id: string, capture: { readonly uri: string; readonly recordedMs: number | null }) =>
        this.finish(id, capture),
      settle: (id: string, result: KeptVoiceRecordingResult) => this.settle(id, result),
      dismiss: (id: string) => this.dismiss(id),
    };
  }

  private update(id: string, change: (recording: KeptRecording) => KeptRecording): void {
    this.load();
    let changed = false;
    this.recordings = this.recordings.map((recording) => {
      if (recording.id !== id) return recording;
      changed = true;
      return change(recording);
    });
    if (changed) this.save();
  }

  /**
   * Deletes what has aged out: a resolved recording after a day or once ten newer exist, an
   * unresolved one after a week. One still recording or transcribing always stays.
   */
  private prune(): void {
    const now = this.now();
    const newestFirst = [...this.recordings].sort(
      (left, right) => right.startedAt - left.startedAt,
    );
    this.recordings = newestFirst.filter((recording, newer) => {
      const age = now - recording.startedAt;
      const expired = ACTIVE.has(recording.status)
        ? false
        : recording.resolvedAt !== null
          ? age > RECENT_RECORDING_MS || newer >= RECENT_RECORDING_LIMIT
          : age > UNRESOLVED_RECORDING_MS;
      if (expired) this.removeFile(recording.uri);
      return !expired;
    });
  }

  private save(): void {
    this.prune();
    try {
      this.files.writeIndex(JSON.stringify(this.recordings));
    } catch {
      // The files themselves are intact; the next save writes the list again.
    }
    this.snapshot = this.recordings;
    for (const listener of this.listeners) listener();
  }

  private readIndex(): string | null {
    try {
      return this.files.readIndex();
    } catch {
      return null;
    }
  }

  private listFiles() {
    try {
      return this.files.list();
    } catch {
      return [];
    }
  }

  /** Makes a cut-off capture whole in the background and records the length it turned out to have. */
  private repair(recording: KeptRecording): void {
    const finalize = this.files.finalize;
    if (!finalize) return;
    void finalize(recording.uri).then(
      (recordedMs) =>
        this.update(recording.id, (current) =>
          current.recordedMs === null
            ? { ...current, recordedMs: Math.round(recordedMs) }
            : current,
        ),
      () => {},
    );
  }

  private keepFile(uri: string, id: string): string {
    try {
      return this.files.keep(uri, id);
    } catch {
      return uri;
    }
  }

  private removeFile(uri: string): void {
    try {
      this.files.remove(uri);
    } catch {}
  }
}

export function keptVoiceRecording(recording: KeptRecording): KeptVoiceRecording {
  return {
    id: recording.id,
    uri: recording.uri,
    ownerKey: recording.ownerKey,
    recordedMs: recording.recordedMs,
  };
}
