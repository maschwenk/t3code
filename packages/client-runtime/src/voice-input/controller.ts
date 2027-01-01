import {
  messageFromError,
  resolveMarkedText,
  translatableMessage,
  type MarkedText,
} from "../errors/translatable.ts";
import * as Schema from "effect/Schema";
import { replaceTextRange } from "@t3tools/shared/composerTrigger";
import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
} from "./transcription.ts";
import { msg, type M } from "gt-i18n";
import type { VoiceDictationOutcome, VoiceDictationReport } from "@t3tools/contracts/speech";
import type { VoiceTranscriptionEngine } from "./transcription.ts";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

export const MICROPHONE_PERMISSION_ERROR = msg(
  "Microphone access is required for voice input. Allow access in your browser or system settings and try again.",
);

function isMicrophonePermissionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "NotAllowedError"
  );
}

function isMicrophoneNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "NotFoundError"
  );
}

export type VoiceInputPhase =
  | "idle"
  | "preparing"
  | "recording"
  | "transcribing"
  | "post-processing"
  | "error";

/** Which known failure `error` describes, so clients label it without reading the text. */
export type VoiceInputErrorCode =
  | "microphone-blocked"
  | "microphone-missing"
  | "draft-unavailable"
  | "already-recording"
  | "unavailable"
  | "still-transcribing"
  | "language-unsupported"
  | "start-failed"
  | "interrupted"
  | "finish-failed"
  | "transcription-failed"
  | "draft-changed"
  | "no-speech"
  | "microphone-failed"
  | "microphone-disconnected";

export type VoiceInputState = {
  readonly phase: VoiceInputPhase;
  readonly error: string | null;
  readonly i18nMessage?: MarkedText;
  readonly errorAction: "retry" | "settings" | null;
  readonly errorCode?: VoiceInputErrorCode;
  /** The keeper holds this dictation's recording; with a "retry" action, Retry transcribes it. */
  readonly keptRecording?: true;
};

export type VoiceInputFailure = ReturnType<typeof messageFromError> & {
  readonly code?: VoiceInputErrorCode | undefined;
};

export function resolveVoiceInputState(state: VoiceInputState, m: M): VoiceInputState {
  return state.i18nMessage === undefined
    ? state
    : { ...state, error: resolveMarkedText(state.i18nMessage, m) };
}

export function voiceInputBlocksSubmission(state: VoiceInputState): boolean {
  return (
    state.phase === "preparing" ||
    state.phase === "recording" ||
    state.phase === "transcribing" ||
    state.phase === "post-processing"
  );
}

export type VoiceDraftSnapshot = {
  readonly ownerKey: string;
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
  /** How a transcript added at the end of `text` must be separated to keep its formatting. */
  readonly appendBoundary?:
    | ((text: string, transcript: string) => "line" | "mark" | "space" | undefined)
    | undefined;
};

export type VoiceRecorderStatus = {
  readonly isFinished: boolean;
  readonly hasError: boolean;
  readonly error: string | null;
  readonly url: string | null;
};

export interface VoiceRecorder {
  readonly uri: string | null;
  prepareToRecordAsync(signal?: AbortSignal): Promise<void>;
  record(): void;
  stop(): Promise<void>;
}

/** How the latest attempt at a kept recording ended. */
export type KeptVoiceRecordingResult = {
  readonly outcome:
    | "inserted"
    | "failed"
    | "empty"
    | "draft-unavailable"
    | "cancelled"
    | "interrupted";
  readonly message?: string;
  /** The transcript this attempt produced, whether or not it reached the draft. */
  readonly text?: string;
};

/**
 * Holds each recording from the moment capture starts until its text lands in the draft or the
 * person dismisses it. The controller never passes a recording it handed here to `deleteRecording`.
 */
export type VoiceRecordingKeeper = {
  /** Capture is about to write `uri` for the draft `ownerKey`; returns the recording's id. */
  readonly begin: (recording: { readonly uri: string; readonly ownerKey: string }) => string;
  /** Capture ended and `uri` is complete; resolves with where the recording now lives. */
  readonly finish: (
    id: string,
    recording: { readonly uri: string; readonly recordedMs: number | null },
  ) => Promise<string>;
  readonly settle: (id: string, result: KeptVoiceRecordingResult) => void;
  /** The person dismissed it; it may now expire like a recording whose text landed. */
  readonly dismiss: (id: string) => void;
};

/** A recording the keeper still holds, offered for Retry without recording again. */
export type KeptVoiceRecording = {
  readonly id: string;
  readonly uri: string;
  readonly ownerKey: string;
  readonly recordedMs: number | null;
};

export type VoiceRecordingHandler = (
  uri: string,
  options: { readonly signal: AbortSignal; readonly durationMillis?: number },
) => Promise<void | "cancelled">;

export type VoiceInputControllerDependencies = {
  readonly recorder: VoiceRecorder;
  readonly recordingDurationMillis?: () => number | undefined;
  /** Chosen once per recording. A file attachment bypasses all transcription services. */
  readonly getRecordingHandler?: () => VoiceRecordingHandler | null;
  readonly canStart?: () => boolean;
  readonly getTranscriber: () => VoiceTranscriber | null;
  readonly requestPermission: () => Promise<{
    readonly granted: boolean;
    readonly canAskAgain: boolean;
  }>;
  readonly configureRecording: () => Promise<void>;
  readonly releaseRecording: () => Promise<void>;
  readonly deleteRecording: (uri: string) => void;
  /** Keep a recording whose transcription failed so the next start retries it without recording again. */
  readonly retryFailedRecording?: boolean;
  /**
   * Keeps every recording until its text lands. Every ending that does not insert text then
   * offers Retry, which prepares the transcriber current at that moment.
   */
  readonly keeper?: VoiceRecordingKeeper;
  /**
   * Optional cleanup of the transcript before insertion. Returning null skips it for this
   * recording; a failure falls back to the raw transcript.
   */
  readonly postProcess?:
    | ((
        transcript: string,
        options: {
          readonly signal: AbortSignal;
          readonly draft: VoiceDraftSnapshot;
          /** The transcript's language as the engine reported it: BCP 47, or "auto". */
          readonly locale: string;
          readonly engine: VoiceTranscriptionEngine | undefined;
        },
      ) => Promise<string> | null)
    | undefined;
  readonly onPostProcessingError?: (error: unknown) => void;
  /** Called once per dictation that got past preparation's first step, however it ended. */
  readonly onOutcome?: (report: VoiceDictationReport) => void;
  /** An editor with uncommitted input can defer the final draft read until that input settles. */
  readonly waitForDraft?: (signal: AbortSignal) => Promise<void> | undefined;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly commitDraft: (
    text: string,
    selection: VoiceDraftSnapshot["selection"],
    rebase?: (draft: VoiceDraftSnapshot, edit?: "paste") => TranscriptCommitResult,
  ) => void;
  /** Fires before returning to idle, only after a recording or transcript reached the draft. */
  readonly onDraftCommitted?: () => void;
  readonly onStateChange: (state: VoiceInputState) => void;
};

type TranscriptCommitResult =
  | {
      readonly kind: "commit";
      readonly text: string;
      readonly selection: { readonly start: number; readonly end: number };
    }
  | { readonly kind: "stale" }
  | { readonly kind: "empty" };

const WORD_SPACELESS_LANGUAGES = new Set(["ja", "zh", "cmn", "yue", "th", "lo", "km", "my"]);

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

// Where `position` in `before` lands in `text`, placed after anything inserted at it.
function mapPosition(before: string, text: string, position: number, suffixFirst: boolean) {
  const shared = Math.min(before.length, text.length);
  const matchesFromEnd = (offset: number) =>
    before[before.length - 1 - offset] === text[text.length - 1 - offset];
  let prefix = 0;
  let suffix = 0;
  // Matching is per UTF-16 unit; never let a boundary split a surrogate pair.
  const scanSuffix = (limit: number) => {
    while (suffix < limit && matchesFromEnd(suffix)) suffix += 1;
    if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) suffix -= 1;
  };
  if (suffixFirst) scanSuffix(shared);
  while (prefix < shared - suffix && before[prefix] === text[prefix]) prefix += 1;
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix -= 1;
  if (!suffixFirst) scanSuffix(shared - prefix);
  if (position < prefix) return position;
  if (position >= before.length - suffix) return position + text.length - before.length;
  return text.length - suffix;
}

export function resolveTranscriptCommit(
  captured: VoiceDraftSnapshot,
  current: VoiceDraftSnapshot | null,
  transcript: string,
  locale: string,
  edit?: "paste",
): TranscriptCommitResult {
  if (!current || current.ownerKey !== captured.ownerKey) {
    return { kind: "stale" };
  }

  const replacement = transcript.trim();
  if (replacement.length === 0) {
    return { kind: "empty" };
  }

  const { text } = current;
  // An edit made while recording (a citation, a paste) is never replaced. The edit's position is
  // ambiguous over repeated text, so insert after the selection under both extreme alignments.
  const unchanged = text === captured.text;
  // A select-all is usually left over from copying the draft, not a request to replace it.
  const coversDraft = ({ start, end }: VoiceDraftSnapshot["selection"]) =>
    text.length > 0 && start === 0 && end === text.length;
  const keepsDraft = unchanged && coversDraft(captured.selection);
  // Leave the transcript with the caret after it, unless a native paste still targets the selection.
  const selection =
    keepsDraft && !edit && coversDraft(current.selection)
      ? { start: text.length, end: text.length }
      : current.selection;
  const end = unchanged
    ? captured.selection.end
    : Math.max(
        mapPosition(captured.text, text, captured.selection.end, false),
        mapPosition(captured.text, text, captured.selection.end, true),
      );
  const start = unchanged && !keepsDraft ? captured.selection.start : end;
  const pasteSpansStart = edit === "paste" && selection.start < start && selection.end > start;
  const isEmptySelection = start === end;
  const language = locale.split(/[-_]/)[0]!.toLowerCase();
  let insertion = replacement;
  const boundary =
    isEmptySelection && end === text.length && captured.appendBoundary?.(text, replacement);
  if (boundary === "line") {
    insertion = `\n${replacement}`;
  } else if (boundary === "space") {
    insertion = ` ${replacement}`;
  } else if (isEmptySelection && !WORD_SPACELESS_LANGUAGES.has(language)) {
    const auto = language === "auto";
    // Auto has no resolved locale: space known word-separated scripts without changing CJK.
    // Bengali and Devanagari vowel signs also match \p{M}; (?!\p{M}) keeps the base match linear,
    // and (?!\p{Pd}) keeps a Hebrew maqaf (a dash, not a word end) joined to the next word.
    const caret = pasteSpansStart ? selection.end : start;
    let leftBase = caret;
    while (leftBase > 0 && /\p{M}/u.test(text[leftBase - 1]!)) leftBase -= 1;
    const left = text.slice(Math.max(0, leftBase - 3), caret);
    const right = text.slice(caret, caret + 3);
    const leftEdge = auto
      ? /(?:(?![\p{M}\p{Pd}])[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}0-9]\p{M}*|[.!?,:;)\]}'"।॥؟،؛۔])$/u
      : /(?:\p{L}|\p{M}|\p{N}|[.!?,:;)\]}'"।॥؟،؛۔])$/u;
    const rightEdge = auto
      ? /^(?:[([{'"]|(?!\p{P})[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}0-9])/u
      : /^[\p{L}\p{M}\p{N}([{'"]/u;
    // Curly quotes and guillemets point either way across languages (»…« in German, ”…” in
    // Swedish), so a mark closes when it hugs the text before it and opens when it hugs the text after.
    // French spaces « and » from their word, so a no-break space still hugs, and in French any space does.
    // A French « or ‹ before the caret always opens, so the dictated word is spaced from it.
    const french = language === "fr";
    const closesQuote = french
      ? /(?:[^\s\p{Ps}\p{Pi}](?:[“”»›…]|\p{Zs}[»›])|[«‹])$/u
      : /[^\s\p{Ps}\p{Pi}](?:[“”«»‹›…]|[\u00A0\u202F][»›])$/u;
    const opensQuote = french
      ? /^(?:[“”«»‹›„]|[«‹]\p{Zs})[\p{L}\p{N}]/u
      : /^(?:[“”«»‹›„]|[«‹][\u00A0\u202F])[\p{L}\p{N}]/u;
    // Percent and currency symbols only close a value after a digit (keeping `$HOME`, `echo 5 $PATH`,
    // `€50`, `%s` intact); degree symbols and emoji always end a token before a dictated word.
    const leftSymbol =
      /(?:\p{N}(?:\p{Zs}?(?:[%‰‱٪]|(?!\$)\p{Sc})|[\u00A0\u202F]?\$)|[°℃℉]|[\p{Emoji_Presentation}\p{Extended_Pictographic}]\uFE0F?)$/u;
    const leftNeedsBoundary =
      (!auto ||
        /^(?!\p{P})[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}\p{N}]/u.test(
          replacement,
        )) &&
      (boundary === "mark" ||
        leftEdge.test(left) ||
        ((closesQuote.test(left) || leftSymbol.test(left)) && !/^\p{P}/u.test(replacement))) &&
      (!right || /^\s/.test(right));
    const rightNeedsBoundary =
      (!auto ||
        /(?![\p{M}\p{Pd}])[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Hangul}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Arabic}\p{N}]\p{M}*$/u.test(
          replacement,
        )) &&
      (rightEdge.test(right) || opensQuote.test(right)) &&
      (!left || /\s$/.test(left));
    insertion = `${leftNeedsBoundary ? " " : ""}${replacement}${rightNeedsBoundary ? " " : ""}`;
  }

  // A native paste still needs to replace its whole selection. Keep the selected
  // letters together immediately before the transcript until the paste succeeds.
  if (pasteSpansStart) {
    const tail = text.slice(end, selection.end);
    return {
      kind: "commit",
      text: text.slice(0, start) + tail + insertion + text.slice(Math.max(end, selection.end)),
      selection: { start: selection.start, end: start + tail.length },
    };
  }
  const result = replaceTextRange(text, start, end, insertion);
  // A selection's end is exclusive. Never expand it across the transcript, or the next paste
  // can erase the spoken words. A range split by the insertion becomes a caret after it.
  const after = (position: number) => result.cursor + Math.max(0, position - end);
  return {
    kind: "commit",
    text: result.text,
    selection:
      selection.start >= start
        ? { start: after(selection.start), end: after(selection.end) }
        : selection.end <= start
          ? selection
          : { start: result.cursor, end: result.cursor },
  };
}

type VoiceInputSession = {
  abandoned: boolean;
  readonly released: Promise<void>;
  readonly release: () => void;
};

let activeSession: VoiceInputSession | null = null;
let activeTranscriptionOperation: Promise<unknown> | null = null;

function acquireSession(): VoiceInputSession | null {
  if (activeSession) return null;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const token = { abandoned: false, released, release };
  activeSession = token;
  return token;
}

function releaseSession(token: VoiceInputSession | null): void {
  if (token && activeSession === token) {
    activeSession = null;
    token.release();
  }
}

/** Runs one transcription at a time across the app; another one in flight rejects it. */
export async function runTranscriptionOperation<T>(operation: () => Promise<T>): Promise<T> {
  if (activeTranscriptionOperation) {
    throw new Error("voice-operation-busy");
  }

  const promise = operation();
  activeTranscriptionOperation = promise;
  try {
    return await promise;
  } finally {
    if (activeTranscriptionOperation === promise) activeTranscriptionOperation = null;
  }
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  return typeof error.code === "string" ? error.code : null;
}

/**
 * What the message on screen leaves out, for the dictation report: the error behind a generic
 * message, or the cause a transcriber wrapped in its own message.
 */
function errorDetail(error: unknown): string | undefined {
  const describe = (value: unknown) => {
    if (!(value instanceof Error)) return String(value);
    const tag = "_tag" in value && typeof value._tag === "string" ? value._tag : value.name;
    return `${tag}: ${value.message}`;
  };
  if (error === undefined || error === null) return undefined;
  const cause = error instanceof Error ? error.cause : undefined;
  if (isVoiceTranscriptionError(error)) return cause === undefined ? undefined : describe(cause);
  const causeText = cause === undefined ? "" : describe(cause);
  const text = describe(error);
  return causeText && !text.includes(causeText) ? `${text} (${causeText})` : text;
}

function withDetail(message: string, error: unknown): string {
  const detail = errorDetail(error);
  return detail ? `${message} ${detail}` : message;
}

function preparationFailure(error: unknown): VoiceInputFailure {
  if (error instanceof Error && error.message === "voice-operation-busy") {
    return {
      ...translatableMessage(msg("Voice transcription is still finishing. Try again shortly.")),
      code: "still-transcribing",
    };
  }
  if (errorCode(error) === "unsupported-locale") {
    return {
      ...translatableMessage(msg("Voice transcription is not available for this language.")),
      code: "language-unsupported",
    };
  }
  return isVoiceTranscriptionError(error) && error.message.trim()
    ? messageFromError(error)
    : {
        ...translatableMessage(msg("Could not prepare voice transcription.")),
        code: "start-failed",
      };
}

function transcriptionFailure(error: unknown): VoiceInputFailure {
  if (error instanceof Error && error.message === "voice-operation-busy") {
    return {
      ...translatableMessage(msg("Voice transcription is still finishing. Try again shortly.")),
      code: "still-transcribing",
    };
  }
  if (isVoiceTranscriptionError(error)) {
    const failure = messageFromError(error);
    return error.code === "transcription-failed"
      ? { ...failure, code: "transcription-failed" }
      : failure;
  }
  return {
    ...translatableMessage(msg("Could not transcribe this recording.")),
    code: "transcription-failed",
  };
}

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

type RetryRecording = {
  readonly uri: string;
  readonly ownerKey: string;
  /** Reused by a retry without a keeper; a kept recording prepares the current transcriber. */
  readonly transcription: PreparedVoiceTranscription | null;
  readonly keptId: string | null;
  readonly recordedMs: number | null;
};

type KeptRecordingState = {
  readonly id: string;
  uri: string;
  readonly ownerKey: string;
  /** Capture has ended and the keeper has the complete file. */
  finished: boolean;
  recordedMs: number | null;
};

export class VoiceInputController {
  private readonly dependencies: VoiceInputControllerDependencies;
  private state: VoiceInputState = IDLE_STATE;
  private operationToken = 0;
  private sessionToken: VoiceInputSession | null = null;
  private transcription: PreparedVoiceTranscription | null = null;
  private recordingHandler: VoiceRecordingHandler | null = null;
  private liveTranscription: Promise<{ text: string | null } | { error: unknown }> | null = null;
  private transcriptionAbortController: AbortController | null = null;
  private postProcessingAbortController: AbortController | null = null;
  private skipPostProcessingRequested = false;
  private capturedDraft: VoiceDraftSnapshot | null = null;
  private recordingUri: string | null = null;
  private readonly ownedRecordingUris = new Set<string>();
  /** Everywhere a kept recording has lived; the keeper owns these files, so none is deleted here. */
  private readonly keptUris = new Set<string>();
  private kept: KeptRecordingState | null = null;
  private recordingKept = false;
  private retrying = false;
  private recordingConfigured = false;
  private finishing = false;
  private startedAt = 0;
  private recordingStartedAt: number | null = null;
  private recordedMs: number | null = null;
  private retryRecording: RetryRecording | null = null;

  constructor(dependencies: VoiceInputControllerDependencies) {
    this.dependencies = dependencies;
  }

  get currentState(): VoiceInputState {
    return this.state;
  }

  /** Records a new dictation; without a keeper, a failed recording is transcribed again instead. */
  start(): Promise<void> {
    return this.begin(false);
  }

  /** Transcribes the kept recording again, or records a new dictation when none is kept. */
  retry(): Promise<void> {
    return this.begin(true);
  }

  private async begin(retryRequested: boolean): Promise<void> {
    if (this.state.phase !== "idle" && this.state.phase !== "error") return;
    const initiatingDraft = this.dependencies.readDraft();
    if (!initiatingDraft) {
      this.setError(msg("This draft is no longer available."), "retry", "draft-unavailable");
      return;
    }
    let sessionToken: VoiceInputSession | null = null;
    const operationToken = ++this.operationToken;
    this.startedAt = performance.now();
    this.recordingStartedAt = null;
    this.recordedMs = null;
    this.recordingKept = false;
    this.retrying = false;
    this.setState({ phase: "preparing", error: null, errorAction: null });

    try {
      for (
        let previousSession = activeSession;
        previousSession?.abandoned;
        previousSession = activeSession
      ) {
        await previousSession.released;
        if (!this.isCurrent(operationToken)) return;
      }
      sessionToken = acquireSession();
      if (!sessionToken) {
        this.fail(msg("Another voice recording is already active."), "retry", "already-recording");
        return;
      }
      this.sessionToken = sessionToken;
      const abortController = new AbortController();
      this.transcriptionAbortController = abortController;

      this.recordingHandler = this.dependencies.getRecordingHandler?.() ?? null;
      const retry = this.retryRecording;
      const retries =
        retry !== null &&
        this.recordingHandler === null &&
        retry.ownerKey === initiatingDraft.ownerKey &&
        (retryRequested || retry.keptId === null);
      // A kept recording that is not retried stays with the keeper; anything else is deleted.
      if (retry && !retries) {
        this.retryRecording = null;
        this.deleteOwnedRecordings();
      }
      if (retry && retries) {
        this.retryRecording = null;
        this.retrying = true;
        this.recordingUri = retry.uri;
        this.capturedDraft = initiatingDraft;
        this.recordedMs = retry.recordedMs;
        if (retry.keptId === null) {
          this.transcription = retry.transcription;
        } else {
          this.kept = {
            id: retry.keptId,
            uri: retry.uri,
            ownerKey: retry.ownerKey,
            finished: true,
            recordedMs: retry.recordedMs,
          };
          this.keptUris.add(retry.uri);
          // The engine may have changed since this recording failed, so prepare the current one.
          const transcriber = this.dependencies.getTranscriber();
          if (!transcriber) {
            this.holdKept("failed");
            this.fail(msg("Voice transcription is not available."), "retry", "unavailable");
            return;
          }
          try {
            this.transcription = await runTranscriptionOperation(() =>
              transcriber.prepare({ signal: abortController.signal }),
            );
          } catch (error) {
            if (this.isCurrent(operationToken)) {
              const failure = preparationFailure(error);
              this.holdKept("failed", failure.message);
              this.failWith(failure, "retry", errorDetail(error));
            }
            return;
          }
          if (!this.isCurrent(operationToken)) return;
        }
        await this.finishRecording(true, this.recordingUri);
        return;
      }
      const transcriber = this.recordingHandler ? null : this.dependencies.getTranscriber();
      if (!transcriber && !this.recordingHandler) {
        this.fail(msg("Voice transcription is not available."), null, "unavailable");
        return;
      }

      const permission = await this.dependencies.requestPermission();
      if (!this.isCurrent(operationToken)) return;
      if (this.dependencies.canStart?.() === false) return this.cancel();
      if (!permission.granted) {
        this.fail(
          msg("Microphone access is required for voice input."),
          permission.canAskAgain ? "retry" : "settings",
          "microphone-blocked",
        );
        return;
      }

      try {
        if (transcriber)
          this.transcription = await runTranscriptionOperation(() =>
            transcriber.prepare({ signal: abortController.signal }),
          );
      } catch (error) {
        if (this.isCurrent(operationToken))
          this.failWith(preparationFailure(error), "retry", errorDetail(error));
        return;
      }
      if (!this.isCurrent(operationToken)) return;

      await this.dependencies.configureRecording();
      this.recordingConfigured = true;
      if (!this.isCurrent(operationToken)) return;
      await this.dependencies.recorder.prepareToRecordAsync(abortController.signal);
      if (!this.isCurrent(operationToken)) return;
      if (this.dependencies.canStart?.() === false) return this.cancel();
      this.recordingUri = this.dependencies.recorder.uri;
      this.rememberRecordingUri(this.recordingUri);

      const capturedDraft = this.dependencies.readDraft();
      if (!capturedDraft || capturedDraft.ownerKey !== initiatingDraft.ownerKey) {
        this.fail(msg("This draft is no longer available."), "retry", "draft-unavailable");
        return;
      }
      this.capturedDraft = capturedDraft;
      if (this.transcription) this.beginKeeping(capturedDraft.ownerKey);
      if (this.transcription?.start && this.recordingUri) {
        const start = this.transcription.start;
        const uri = this.recordingUri;
        this.liveTranscription = runTranscriptionOperation(() =>
          start(uri, { signal: abortController.signal }),
        ).then(
          (text) => ({ text }),
          (error: unknown) => {
            if (this.isCurrent(operationToken) && this.state.phase === "recording") {
              const failure = transcriptionFailure(error);
              this.markRecordingEnded();
              this.holdKept("failed", failure.message);
              this.report("failed", withDetail(failure.message, error));
              void this.discardRecording(failure);
            }
            return { error };
          },
        );
      }
      this.dependencies.recorder.record();
      this.recordingStartedAt = performance.now();
      this.setState({ phase: "recording", error: null, errorAction: null });
    } catch (error) {
      if (!this.isCurrent(operationToken)) return;
      if (this.kept && !this.kept.finished) this.discardKept();
      if (isMicrophonePermissionError(error))
        this.fail(MICROPHONE_PERMISSION_ERROR, "retry", "microphone-blocked");
      else if (isMicrophoneNotFoundError(error))
        this.fail(msg("No microphone found."), "settings", "microphone-missing");
      else this.fail(msg("Could not start voice recording."), "retry", "start-failed");
    } finally {
      if (sessionToken && this.sessionToken === sessionToken) {
        // Idle here is a failed start cancelled from inside `onStateChange`.
        if (
          this.isCurrent(operationToken) &&
          (this.state.phase === "error" || this.state.phase === "idle")
        ) {
          await this.releaseResources();
        } else if (!this.isCurrent(operationToken) && !this.finishing) {
          await this.releaseResources();
        }
      }
    }
  }

  stop(): Promise<void> {
    if (this.state.phase !== "recording") return Promise.resolve();
    return this.finishRecording(false, null);
  }

  /**
   * `reason` names who cancelled, for the dictation report; the person by default. With a keeper,
   * cancelling a recording in progress discards it, but cancelling its transcription keeps the
   * recording and offers Retry.
   */
  cancel(reason = "cancelled by the person"): void {
    switch (this.state.phase) {
      case "idle":
        return;
      case "error":
        if (this.retryRecording?.keptId) this.dismissKept(this.retryRecording.keptId);
        this.retryRecording = null;
        this.deleteOwnedRecordings();
        this.setState(IDLE_STATE);
        return;
      case "recording":
        this.markRecordingEnded();
        this.report("cancelled", reason);
        this.discardKept();
        void this.discardRecording(null);
        return;
      case "preparing":
      case "transcribing":
      case "post-processing": {
        // Only a recording that finished capturing has anything to retry.
        const kept = this.kept?.finished === true && this.holdKept("cancelled");
        this.report("cancelled", reason);
        this.invalidateOperation();
        if (kept) {
          this.setError(msg("Voice transcription was cancelled."), "retry");
        } else {
          this.setState(IDLE_STATE);
        }
        return;
      }
    }
  }

  skipPostProcessing(): void {
    if (this.state.phase !== "post-processing") return;
    this.skipPostProcessingRequested = true;
    this.postProcessingAbortController?.abort();
  }

  interruptRecording(
    failure: VoiceInputFailure = {
      ...translatableMessage(msg("Voice recording was interrupted.")),
      code: "interrupted",
    },
    completedUri: string | null = null,
    reason?: string,
  ): Promise<void> | void {
    if (this.state.phase === "preparing") {
      // A retry interrupted while it prepares still has its finished recording.
      if (this.kept?.finished) this.holdKept("interrupted", failure.message);
      this.report("interrupted", reason ?? failure.message);
      this.invalidateOperation();
      this.setFailure(failure, "retry");
      return;
    }
    if (this.state.phase !== "recording") return;
    this.markRecordingEnded();
    this.rememberRecordingUri(completedUri);
    this.recordingUri = completedUri ?? this.recordingUri;
    this.holdKept("interrupted", failure.message);
    this.report("interrupted", reason ?? failure.message);
    return this.discardRecording(failure);
  }

  appMovedToBackground(): Promise<void> | void {
    return this.interruptRecording(
      this.state.phase === "preparing"
        ? translatableMessage(msg("Voice input stopped when the app moved to the background."))
        : undefined,
      null,
      "app moved to the background",
    );
  }

  handleRecorderStatus(status: VoiceRecorderStatus): Promise<void> | void {
    if (this.state.phase !== "recording") return;
    if (status.url && this.recordingUri && status.url !== this.recordingUri) return;
    if (status.hasError) {
      return this.interruptRecording(
        status.error === null ? undefined : { message: status.error },
        status.url,
      );
    }
    if (status.isFinished) {
      if (!status.url) {
        return this.interruptRecording();
      }
      return this.finishRecording(true, status.url);
    }
  }

  ownerChanged(): void {
    if (this.state.phase === "idle") return;
    this.cancel("the draft's owner changed");
  }

  /** Offers Retry for a recording the keeper still holds, such as one cut off by an app restart. */
  offerKeptRecording(recording: KeptVoiceRecording, message: string): boolean {
    if (this.state.phase !== "idle" || !this.dependencies.keeper) return false;
    this.keptUris.add(recording.uri);
    this.retryRecording = {
      uri: recording.uri,
      ownerKey: recording.ownerKey,
      transcription: null,
      keptId: recording.id,
      recordedMs: recording.recordedMs,
    };
    this.setError(message, "retry", "interrupted");
    return true;
  }

  dispose(): void {
    switch (this.state.phase) {
      case "idle":
        return;
      case "error":
        // A kept recording is not dismissed, so the next launch can offer it again.
        this.retryRecording = null;
        this.deleteOwnedRecordings();
        this.setState(IDLE_STATE);
        return;
      case "recording":
        this.markRecordingEnded();
        this.report("cancelled", "voice input was disposed");
        void this.discardRecording(null);
        return;
      default:
        this.report("cancelled", "voice input was disposed");
        this.invalidateOperation();
        this.setState(IDLE_STATE);
    }
  }

  private async finishRecording(
    alreadyStopped: boolean,
    completedUri: string | null,
  ): Promise<void> {
    if (this.finishing || (this.state.phase !== "recording" && this.state.phase !== "preparing"))
      return;
    this.finishing = true;
    const operationToken = this.operationToken;
    this.markRecordingEnded();
    this.setState({ phase: "transcribing", error: null, errorAction: null });

    let pendingRelease: Promise<void> | undefined;
    try {
      let durationMillis: number | undefined;
      if (this.recordingHandler && !alreadyStopped) {
        // Native meters reset on stop. If unavailable, the WAV fallback carries its own duration.
        try {
          durationMillis = this.dependencies.recordingDurationMillis?.();
        } catch {}
      }
      if (!alreadyStopped) await this.dependencies.recorder.stop();
      if (this.recordingHandler) pendingRelease = this.releaseAudioSession();
      else await this.releaseAudioSession();
      this.recordingUri = completedUri ?? this.dependencies.recorder.uri ?? this.recordingUri;
      this.rememberRecordingUri(this.recordingUri);
      await this.finishKeeping();
      if (this.kept) this.recordingUri = this.kept.uri;
      if (!this.isCurrent(operationToken)) return;
      const transcription = this.transcription;
      const recordingUri = this.recordingUri;
      if (this.recordingHandler && recordingUri && this.transcriptionAbortController) {
        if (this.dependencies.readDraft()?.ownerKey !== this.capturedDraft?.ownerKey) {
          this.setError(msg("This draft is no longer available."), "retry", "draft-unavailable");
          return;
        }
        const result = await this.recordingHandler(recordingUri, {
          ...(durationMillis === undefined ? {} : { durationMillis }),
          signal: this.transcriptionAbortController.signal,
        });
        if (!this.isCurrent(operationToken)) return;
        if (result !== "cancelled") this.dependencies.onDraftCommitted?.();
        this.setState(IDLE_STATE);
        return;
      }
      if (
        !transcription ||
        (!transcription.streaming && !recordingUri) ||
        !this.transcriptionAbortController ||
        !this.capturedDraft
      ) {
        const message = msg("Could not finish voice recording.");
        this.holdKept("failed", message);
        this.fail(message, "retry", "finish-failed");
        return;
      }

      const signal = this.transcriptionAbortController.signal;
      const capturedDraft = this.capturedDraft;
      let transcript: string;
      // A live start that resolved without text leaves the recorded file as the only source.
      let fromFile = false;
      try {
        const live = this.liveTranscription ? await this.liveTranscription : null;
        if (live && "error" in live) throw live.error;
        fromFile = live?.text == null && !transcription.streaming;
        transcript =
          live?.text ??
          (await runTranscriptionOperation(() =>
            transcription.streaming
              ? transcription.streaming.finish({ signal })
              : transcription.transcribe(recordingUri!, { signal }),
          ));
      } catch (error) {
        if (this.isCurrent(operationToken)) {
          const failure = transcriptionFailure(error);
          if (
            !this.holdKept("failed", failure.message) &&
            this.dependencies.retryFailedRecording &&
            errorCode(error) !== "preparation-failed" &&
            fromFile &&
            recordingUri
          ) {
            this.retryRecording = {
              uri: recordingUri,
              ownerKey: capturedDraft.ownerKey,
              transcription,
              keptId: null,
              recordedMs: null,
            };
          }
          this.failWith(failure, "retry", errorDetail(error));
        }
        return;
      }
      if (!this.isCurrent(operationToken)) return;

      const postProcessingAbortController = new AbortController();
      const cleanup =
        transcript.trim().length > 0
          ? this.dependencies.postProcess?.(transcript, {
              signal: postProcessingAbortController.signal,
              draft: capturedDraft,
              locale: transcription.locale,
              engine: transcription.engine,
            })
          : null;
      if (cleanup) {
        this.setState({ phase: "post-processing", error: null, errorAction: null });
        this.postProcessingAbortController = postProcessingAbortController;
        this.skipPostProcessingRequested = false;
        const rawTranscript = transcript;
        try {
          // Skip resolves immediately with the raw transcript; the abort signal tells the
          // provider request to stop but its settlement is not awaited.
          transcript = await Promise.race([
            cleanup,
            new Promise<string>((resolve) =>
              postProcessingAbortController.signal.addEventListener(
                "abort",
                () => resolve(rawTranscript),
                { once: true },
              ),
            ),
          ]);
        } catch (error) {
          if (!this.skipPostProcessingRequested) {
            this.dependencies.onPostProcessingError?.(error);
          }
        }
        if (!this.isCurrent(operationToken)) return;
      }

      const pendingInput = transcript.trim() ? this.dependencies.waitForDraft?.(signal) : undefined;
      if (pendingInput) {
        await pendingInput;
        if (!this.isCurrent(operationToken)) return;
      }
      const result = resolveTranscriptCommit(
        capturedDraft,
        this.dependencies.readDraft(),
        transcript,
        transcription.locale,
      );
      if (result.kind === "stale" && this.kept) {
        // The text has nowhere to go, so the keeper holds it with the recording.
        const message = msg("This draft is no longer available.");
        this.settleKept({ outcome: "draft-unavailable", message, text: transcript });
        this.recordingKept = true;
        this.report("draft-changed", null, transcript.length);
        this.setFailure({ ...translatableMessage(message), code: "draft-unavailable" }, null, true);
        return;
      }
      if (result.kind === "stale") {
        this.report("draft-changed", null, transcript.length);
        this.setError(
          msg("The draft changed while voice input was running. The transcript was not added."),
          "retry",
          "draft-changed",
        );
        return;
      }
      if (result.kind === "empty") {
        const message = msg("No speech was detected.");
        this.holdKept("empty", message);
        this.report("empty", null, transcript.length);
        this.setError(message, "retry", "no-speech");
        return;
      }

      this.report("inserted", null, transcript.length);
      const { locale } = transcription;
      this.dependencies.commitDraft(result.text, result.selection, (draft, edit) =>
        resolveTranscriptCommit(capturedDraft, draft, transcript, locale, edit),
      );
      this.settleKept({ outcome: "inserted", text: transcript });
      this.dependencies.onDraftCommitted?.();
      this.setState(IDLE_STATE);
    } catch (error) {
      if (this.isCurrent(operationToken)) {
        if (this.recordingHandler && isVoiceTranscriptionError(error)) {
          this.failWith(transcriptionFailure(error), "retry", errorDetail(error));
          return;
        }
        const message = msg("Could not finish voice recording.");
        this.holdKept("failed", message);
        this.fail(message, "retry", "finish-failed", errorDetail(error));
      }
    } finally {
      this.finishing = false;
      await this.releaseResources(pendingRelease);
    }
  }

  private async discardRecording(failure: VoiceInputFailure | null): Promise<void> {
    this.invalidateOperation();
    if (failure?.message) this.setFailure(failure, "retry");
    else this.setState(IDLE_STATE);
    await this.releaseResources();
  }

  private async releaseResources(pendingRelease?: Promise<void>): Promise<void> {
    if (this.sessionToken) this.sessionToken.abandoned = true;
    if (pendingRelease) await pendingRelease;
    this.transcriptionAbortController?.abort();
    this.postProcessingAbortController?.abort();
    this.rememberRecordingUri(this.recordingUri);
    try {
      this.rememberRecordingUri(this.dependencies.recorder.uri);
    } catch {}
    if (this.recordingConfigured) {
      try {
        await this.dependencies.recorder.stop();
      } catch {}
    }
    await this.liveTranscription;
    this.liveTranscription = null;
    // Capture has stopped, so a recording that ended early is complete on disk.
    await this.finishKeeping();
    this.kept = null;
    this.recordingUri = null;
    this.deleteOwnedRecordings();
    await this.releaseAudioSession();
    releaseSession(this.sessionToken);
    this.sessionToken = null;
    this.capturedDraft = null;
    this.transcription = null;
    this.recordingHandler = null;
    this.transcriptionAbortController = null;
    this.postProcessingAbortController = null;
    this.skipPostProcessingRequested = false;
  }

  private deleteOwnedRecordings(): void {
    for (const uri of this.ownedRecordingUris) {
      if (uri === this.retryRecording?.uri || this.keptUris.has(uri)) continue;
      try {
        this.dependencies.deleteRecording(uri);
      } catch {}
    }
    this.ownedRecordingUris.clear();
    if (this.retryRecording && this.retryRecording.keptId === null) {
      this.ownedRecordingUris.add(this.retryRecording.uri);
    }
  }

  private rememberRecordingUri(uri: string | null): void {
    if (uri && !this.keptUris.has(uri)) this.ownedRecordingUris.add(uri);
  }

  private keepUri(uri: string): void {
    this.keptUris.add(uri);
    this.ownedRecordingUris.delete(uri);
  }

  private beginKeeping(ownerKey: string): void {
    const keeper = this.dependencies.keeper;
    const uri = this.recordingUri;
    if (!keeper || !uri) return;
    let id: string;
    try {
      id = keeper.begin({ uri, ownerKey });
    } catch {
      return;
    }
    this.kept = { id, uri, ownerKey, finished: false, recordedMs: null };
    this.keepUri(uri);
  }

  /** Hands the complete capture to the keeper, which may move it somewhere lasting. */
  private async finishKeeping(): Promise<void> {
    const kept = this.kept;
    const keeper = this.dependencies.keeper;
    if (!kept || kept.finished || !keeper) return;
    kept.finished = true;
    if (this.recordingUri && !this.keptUris.has(this.recordingUri)) {
      // The recorder reported the finished file under another name.
      kept.uri = this.recordingUri;
      this.keepUri(kept.uri);
    }
    try {
      kept.uri = await keeper.finish(kept.id, { uri: kept.uri, recordedMs: kept.recordedMs });
    } catch {
      // The recording stays where capture wrote it, and the keeper still lists it.
    }
    this.keepUri(kept.uri);
    if (this.retryRecording?.keptId === kept.id) {
      this.retryRecording = { ...this.retryRecording, uri: kept.uri };
    }
  }

  private settleKept(result: KeptVoiceRecordingResult): void {
    const kept = this.kept;
    if (!kept) return;
    try {
      this.dependencies.keeper?.settle(kept.id, result);
    } catch {}
  }

  /** Settles this attempt and offers its recording for Retry; false when nothing is kept. */
  private holdKept(outcome: KeptVoiceRecordingResult["outcome"], message?: string): boolean {
    const kept = this.kept;
    if (!kept) return false;
    this.settleKept(message === undefined ? { outcome } : { outcome, message });
    this.retryRecording = {
      uri: kept.uri,
      ownerKey: kept.ownerKey,
      transcription: null,
      keptId: kept.id,
      recordedMs: kept.recordedMs ?? this.recordedMs,
    };
    this.recordingKept = true;
    return true;
  }

  private discardKept(): void {
    const kept = this.kept;
    if (!kept) return;
    this.settleKept({ outcome: "cancelled" });
    this.dismissKept(kept.id);
  }

  private dismissKept(id: string): void {
    try {
      this.dependencies.keeper?.dismiss(id);
    } catch {}
  }

  private markRecordingEnded(): void {
    if (this.recordingStartedAt !== null)
      this.recordedMs = performance.now() - this.recordingStartedAt;
    if (this.kept && !this.kept.finished) this.kept.recordedMs = this.recordedMs;
  }

  private async releaseAudioSession(): Promise<void> {
    if (!this.recordingConfigured) return;
    try {
      await this.dependencies.releaseRecording();
      this.recordingConfigured = false;
    } catch {}
  }

  private invalidateOperation(): void {
    this.operationToken += 1;
    if (this.sessionToken) this.sessionToken.abandoned = true;
    this.transcriptionAbortController?.abort();
    this.postProcessingAbortController?.abort();
  }

  private isCurrent(operationToken: number): boolean {
    return operationToken === this.operationToken;
  }

  private setError(
    error: string,
    errorAction: VoiceInputState["errorAction"],
    errorCode?: VoiceInputErrorCode,
  ): void {
    this.setFailure({ ...translatableMessage(error), code: errorCode }, errorAction);
  }

  private setFailure(
    failure: VoiceInputFailure,
    errorAction: VoiceInputState["errorAction"],
    keptRecording = this.retryRecording !== null && this.retryRecording.keptId !== null,
  ) {
    this.setState({
      phase: "error",
      error: failure.message,
      errorAction,
      ...(failure.code === undefined ? {} : { errorCode: failure.code }),
      ...(failure.i18nMessage === undefined ? {} : { i18nMessage: failure.i18nMessage }),
      ...(keptRecording ? { keptRecording: true as const } : {}),
    });
  }

  private fail(
    error: string,
    errorAction: VoiceInputState["errorAction"],
    errorCode?: VoiceInputErrorCode,
    detail?: string,
  ): void {
    this.failWith({ ...translatableMessage(error), code: errorCode }, errorAction, detail);
  }

  private failWith(
    failure: VoiceInputFailure,
    errorAction: VoiceInputState["errorAction"],
    detail?: string,
  ): void {
    this.report("failed", detail ? `${failure.message} ${detail}` : failure.message);
    this.setFailure(failure, errorAction);
  }

  // Runs before the state change, so the report names the phase the dictation ended in.
  private report(
    outcome: VoiceDictationOutcome,
    reason: string | null,
    transcriptChars?: number,
  ): void {
    const phase = this.state.phase;
    if (!this.dependencies.onOutcome || phase === "idle" || phase === "error") return;
    const now = performance.now();
    const recordedMs =
      this.recordedMs ?? (this.recordingStartedAt === null ? null : now - this.recordingStartedAt);
    try {
      this.dependencies.onOutcome({
        outcome,
        phase,
        totalMs: Math.round(Math.max(0, now - this.startedAt)),
        ...(reason ? { reason: reason.slice(0, 300) } : {}),
        ...(recordedMs === null ? {} : { recordedMs: Math.round(Math.max(0, recordedMs)) }),
        ...(transcriptChars === undefined ? {} : { transcriptChars }),
        ...(this.recordingKept ? { recordingKept: true } : {}),
        ...(this.retrying ? { retry: true } : {}),
      });
    } catch {}
  }

  private setState(state: VoiceInputState): void {
    if ((state.phase === "idle" || state.phase === "error") && this.sessionToken) {
      this.sessionToken.abandoned = true;
    }
    this.state = state;
    this.dependencies.onStateChange(state);
  }
}

export function resetVoiceInputGlobalsForTests(): void {
  activeSession = null;
  activeTranscriptionOperation = null;
}
