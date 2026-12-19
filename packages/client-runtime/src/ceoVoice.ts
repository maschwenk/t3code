// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- A real-time audio loop fed by native and Web Audio callbacks, outside an Effect runtime.

import {
  CEO_VOICE_MAX_EVENTS_PER_SEND,
  type CeoNote,
  type CeoVoiceClientEvent,
  type CeoVoiceConnectInput,
  type CeoVoiceMode,
  type CeoVoiceSendInput,
  type CeoVoiceServerEvent,
  type FactoryAskId,
  type ThreadId,
} from "@t3tools/contracts";

/**
 * CEO mode's voice on a client, minus the audio hardware and the socket, which each platform
 * brings. The server holds the realtime voice session; see `ceoVoice.ts` in contracts.
 */

/** Why a voice stream ended without the client closing it. */
export type CeoVoiceFailureReason =
  | "not_configured"
  | "capped"
  | "unavailable"
  | "unknown_session"
  | "disabled"
  | "unauthorized"
  | "lost";

export type CeoVoiceStreamEnd =
  | { readonly kind: "closed" }
  | {
      readonly kind: "failed";
      readonly reason: CeoVoiceFailureReason;
      readonly message: string;
    };

export type CeoVoiceSendOutcome = "sent" | "unknown_session" | "failed";

/** The two RPCs, as `createCeoVoiceTransport` builds them over an environment's connection. */
export interface CeoVoiceTransport {
  /**
   * Opens `ceo.voice.connect`: `onEvent` for each server event, then `onEnd` once, unless the
   * returned function closed it first. Closing ends the voice session and its billing.
   */
  readonly connect: (
    input: CeoVoiceConnectInput,
    handlers: {
      readonly onEvent: (event: CeoVoiceServerEvent) => void;
      readonly onEnd: (end: CeoVoiceStreamEnd) => void;
    },
  ) => () => void;
  /** One `ceo.voice.send`; never rejects. */
  readonly send: (input: CeoVoiceSendInput) => Promise<CeoVoiceSendOutcome>;
}

/** The platform's player. Audio is base64 16-bit little-endian mono PCM at 24 kHz. */
export interface CeoVoiceAudioOutput {
  /** Queues assistant audio; plays it in order, starting at once. */
  readonly play: (pcm: string) => void;
  /** Stops playback now and drops everything queued. */
  readonly clear: () => void;
  /** A soft non-verbal sound while Claude works and no answer has started. Never words. */
  readonly setWorkingCue: (on: boolean) => void;
}

export interface CeoVoiceTimers {
  readonly now: () => number;
  /** Runs `callback` after `ms`; the returned function cancels it. */
  readonly after: (ms: number, callback: () => void) => () => void;
}

export interface CeoVoiceBubble {
  /** In order across the session: a reconnected stream's turns come after the old stream's. */
  readonly turn: number;
  readonly speaker: "user" | "assistant";
  readonly via: "voice" | "typed";
  readonly text: string;
}

/** An action Claude took for the user. The voice can reword it; this is what happened. */
export interface CeoVoiceAction {
  readonly key: string;
  readonly threadId: ThreadId;
  /** Set when it answered a factory card; `threadId` is then its project's lead thread. */
  readonly askId?: FactoryAskId;
  readonly title: string;
  readonly outcome: "pending" | "done" | "stale";
  readonly summary: string;
  /** `ceo.undo` takes it until `undoUntilMs`. Null unless pending. */
  readonly actionId: string | null;
  /** On this device's clock, so a skewed clock can't hide or stretch the undo window. */
  readonly undoUntilMs: number | null;
}

/** Only the exact action's receipt proves delivery. Losing an undo button proves nothing. */
export function ceoVoiceReceipt(action: CeoVoiceAction, notes: readonly CeoNote[]) {
  if (action.outcome !== "pending" || action.actionId === null) return undefined;
  return notes.find(
    (note) => note.actionId === action.actionId && note.threadId === action.threadId,
  );
}

export interface CeoVoiceUsage {
  readonly sessionSeconds: number;
  readonly todaySeconds: number;
  readonly todayUsd: number;
  readonly capUsd: number;
}

export interface CeoVoiceView {
  /** `starting` until this stream's first `state` event; the rest are the server's states. */
  readonly phase: "starting" | "connecting" | "live" | "asleep" | "capped" | "ended";
  /** The server's word: the mic is ignored (read-aloud). */
  readonly muted: boolean;
  /** Mic audio goes up now: the user unmuted and the platform has the microphone. */
  readonly micOn: boolean;
  /** The stream dropped and a fresh one is on its way. */
  readonly reconnecting: boolean;
  /** The server's line for the user, such as why voice stopped. */
  readonly note: string | null;
  readonly failure: { readonly reason: CeoVoiceFailureReason; readonly message: string } | null;
  /** Voice can't go on here today: show text mode with `note`, else `failure.message`. */
  readonly textFallback: boolean;
  readonly bubbles: ReadonlyArray<CeoVoiceBubble>;
  /** The card spoken requests act on. */
  readonly card: {
    readonly threadId: ThreadId;
    readonly briefKey: string | null;
    /** Set on a factory card, whose `threadId` is its project's lead thread. */
    readonly askId?: FactoryAskId;
  } | null;
  /** Newest last. */
  readonly actions: ReadonlyArray<CeoVoiceAction>;
  readonly usage: CeoVoiceUsage | null;
  readonly playing: boolean;
  readonly working: boolean;
  readonly userSpeaking: boolean;
}

export interface CeoVoiceSession {
  /** Shaped for `useSyncExternalStore`: the same object until something changed. */
  readonly getView: () => CeoVoiceView;
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * One mic chunk of 20 to 500 ms; `level` is its RMS on the 16-bit scale. `heardCue`: the
   * platform's working sound was audible while it was captured, so its echo is not the user.
   */
  readonly micAudio: (chunk: {
    readonly pcm: string;
    readonly durationMs: number;
    readonly level: number;
    readonly heardCue?: boolean;
  }) => void;
  /** The player started playing assistant audio, or its queue ran dry. */
  readonly playbackChanged: (playing: boolean) => void;
  readonly mute: () => void;
  readonly unmute: () => void;
  /** Goes straight to Claude; the voice then says the result. */
  readonly typed: (text: string) => void;
  /** A tap, key or headset press: reconnects a sleeping session. */
  readonly wake: () => void;
  /** The platform lost the microphone and speaker for a while (a call, Siri), or got them back. */
  readonly audioInterrupted: (interrupted: boolean) => void;
  /** Closes the stream, which ends the voice session and stops billing. */
  readonly close: () => void;
}

export interface CeoVoiceSessionOptions {
  readonly transport: CeoVoiceTransport;
  readonly audio: CeoVoiceAudioOutput;
  readonly mode: CeoVoiceMode;
  readonly source: "web" | "mobile";
  /** A new id per stream, 1 to 64 characters. */
  readonly makeSessionId: () => string;
  readonly timers?: CeoVoiceTimers;
}

const MAX_SENDS_IN_FLIGHT = 4;
/** Mic audio held before the first `state` event, and while asleep before the user talks. */
const PRE_ROLL_MS = 800;
/** A send backlog past this drops its oldest mic audio: late audio is worth less than new. */
const MAX_QUEUED_AUDIO_MS = 8_000;
const PLAYBACK_REPORT_EVERY_MS = 5_000;
/** A gap between chunks shorter than this is not the queue running dry. */
const PLAYBACK_DRAINED_AFTER_MS = 250;
const WORKING_CUE_AFTER_MS = 900;
const WORKING_CUE_MAX_MS = 12_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];
const BUBBLES_KEPT = 12;
const ACTIONS_KEPT = 6;
const UNDO_WINDOW_MS = 5_000;
const MAX_TYPED_LENGTH = 2_000;
/** The server's speech detector: speech starts after 60 ms above an RMS of 500, ends after 700 ms below. */
const SPEECH_LEVEL = 500;
const SPEECH_START_MS = 60;
const SPEECH_END_MS = 700;

interface Speech {
  readonly speaking: boolean;
  readonly loudMs: number;
  readonly quietMs: number;
}

const QUIET: Speech = { speaking: false, loudMs: 0, quietMs: 0 };

function nextSpeech(state: Speech, chunk: { readonly durationMs: number; readonly level: number }) {
  const loud = chunk.level >= SPEECH_LEVEL;
  const loudMs = loud ? state.loudMs + chunk.durationMs : 0;
  const quietMs = loud ? 0 : state.quietMs + chunk.durationMs;
  const speaking = state.speaking ? quietMs < SPEECH_END_MS : loudMs >= SPEECH_START_MS;
  return {
    state: { speaking, loudMs, quietMs },
    started: speaking && !state.speaking,
    ended: !speaking && state.speaking,
  };
}

/** Appends a transcript fragment to the bubble with its turn number, or starts a bubble. */
export function appendCeoVoiceTranscript(
  bubbles: ReadonlyArray<CeoVoiceBubble>,
  fragment: CeoVoiceBubble,
): ReadonlyArray<CeoVoiceBubble> {
  for (let index = bubbles.length - 1; index >= 0; index--) {
    const bubble = bubbles[index]!;
    if (bubble.turn !== fragment.turn) continue;
    const next = [...bubbles];
    next[index] = { ...bubble, text: bubble.text + fragment.text };
    return next;
  }
  return [...bubbles, fragment].slice(-BUBBLES_KEPT);
}

/** Where an action's undo window ends on this device's clock. */
function undoUntil(commitsAt: string | null, receivedAtMs: number): number | null {
  if (commitsAt === null) return null;
  const serverMs = Date.parse(commitsAt);
  const left = serverMs - receivedAtMs;
  // A clock that disagrees with the server's by more than the window itself is not trusted.
  return Number.isFinite(left) && left > 0 && left <= UNDO_WINDOW_MS + 1_000
    ? serverMs
    : receivedAtMs + UNDO_WINDOW_MS;
}

const REAL_TIMERS: CeoVoiceTimers = {
  now: () => Date.now(),
  after: (ms, callback) => {
    const handle = setTimeout(callback, ms);
    return () => clearTimeout(handle);
  },
};

interface Queued {
  readonly event: CeoVoiceClientEvent;
  readonly audioMs: number;
}

const audioMsOf = (entries: ReadonlyArray<Queued>) =>
  entries.reduce((total, entry) => total + entry.audioMs, 0);

/** Drops the oldest mic audio until at most `limitMs` of it is left; other events stay. */
function trimAudio(entries: Array<Queued>, limitMs: number): Array<Queued> {
  let excess = audioMsOf(entries) - limitMs;
  if (excess <= 0) return entries;
  return entries.filter((entry) => {
    if (excess <= 0 || entry.audioMs === 0) return true;
    excess -= entry.audioMs;
    return false;
  });
}

/** One voice session for as long as it is open; a dropped stream reconnects with a fresh one. */
export function createCeoVoiceSession(options: CeoVoiceSessionOptions): CeoVoiceSession {
  const timers = options.timers ?? REAL_TIMERS;
  const listeners = new Set<() => void>();
  let micRequested = options.mode === "talk";
  let interrupted = false;
  let view: CeoVoiceView = {
    phase: "starting",
    muted: !micRequested,
    micOn: micRequested,
    reconnecting: false,
    note: null,
    failure: null,
    textFallback: false,
    bubbles: [],
    card: null,
    actions: [],
    usage: null,
    playing: false,
    working: false,
    userSpeaking: false,
  };
  let closed = false;
  let actionCount = 0;

  const setView = (patch: Partial<CeoVoiceView>) => {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof CeoVoiceView>) {
      if (!Object.is(view[key], patch[key])) changed = true;
    }
    if (!changed) return;
    view = { ...view, ...patch };
    for (const listener of listeners) listener();
  };

  // The stream and its sends.
  let generation = 0;
  let sessionId = "";
  let seq = 0;
  let ready = false;
  let dead = true;
  let inFlight = 0;
  let queue: Array<Queued> = [];
  let closeStream: (() => void) | null = null;
  let reconnects = 0;
  let cancelReconnect: (() => void) | null = null;
  // Each stream numbers its transcript turns from 0; a later stream's go after the earlier ones.
  let turnBase = 0;
  let turnsSeen = 0;

  const flush = () => {
    if (!ready || dead || closed) return;
    while (inFlight < MAX_SENDS_IN_FLIGHT && queue.length > 0) {
      const batch = queue.splice(0, CEO_VOICE_MAX_EVENTS_PER_SEND);
      const sentBy = generation;
      inFlight += 1;
      void options.transport
        .send({ voiceSessionId: sessionId, seq: seq++, events: batch.map((entry) => entry.event) })
        .catch((): CeoVoiceSendOutcome => "failed")
        .then((outcome) => {
          if (sentBy !== generation) return;
          inFlight -= 1;
          // The server no longer holds this session: everything after it would be dropped too.
          if (outcome === "unknown_session") {
            dead = true;
            queue = [];
            return;
          }
          flush();
        });
    }
  };

  const enqueue = (entry: Queued) => {
    // Ended for good: nothing will carry these.
    if (closed || view.phase === "ended" || view.phase === "capped") return;
    queue.push(entry);
    queue = trimAudio(queue, ready ? MAX_QUEUED_AUDIO_MS : PRE_ROLL_MS);
    flush();
  };
  const enqueueControl = (event: CeoVoiceClientEvent) => enqueue({ event, audioMs: 0 });

  // The user's speech, by the server's own rule, for the working cue and the asleep gate.
  let speech = QUIET;
  let heldWhileAsleep: Array<Queued> = [];
  let sendingWhileAsleep = false;

  // Playback reports.
  let reportedPlaying = false;
  let cancelHeartbeat: (() => void) | null = null;
  let cancelDrained: (() => void) | null = null;

  const heartbeat = () => {
    cancelHeartbeat = timers.after(PLAYBACK_REPORT_EVERY_MS, () => {
      cancelHeartbeat = null;
      if (!reportedPlaying || closed) return;
      enqueueControl({ type: "playback", playing: true });
      heartbeat();
    });
  };
  /** Playback was dropped, not drained: no report may say it still plays. */
  const stopPlaybackReports = () => {
    cancelHeartbeat?.();
    cancelHeartbeat = null;
    cancelDrained?.();
    cancelDrained = null;
    reportedPlaying = false;
    setView({ playing: false });
  };

  // The working cue: from the end of a request until the first word of the answer.
  let waitingSince: number | null = null;
  let heardWords = false;
  let cuePlaying = false;
  let processing = false;
  let cancelCueCheck: (() => void) | null = null;

  const checkCue = () => {
    cancelCueCheck?.();
    cancelCueCheck = null;
    const elapsed = waitingSince === null ? null : timers.now() - waitingSince;
    const on =
      elapsed !== null &&
      heardWords &&
      !closed &&
      view.phase === "live" &&
      !view.playing &&
      !speech.speaking &&
      elapsed >= WORKING_CUE_AFTER_MS &&
      elapsed < WORKING_CUE_MAX_MS;
    if (on !== cuePlaying) {
      cuePlaying = on;
      options.audio.setWorkingCue(on);
    }
    const working = on || (processing && view.phase === "live" && !speech.speaking && !closed);
    if (working !== view.working) setView({ working });
    if (elapsed === null || closed) return;
    const next =
      elapsed < WORKING_CUE_AFTER_MS
        ? WORKING_CUE_AFTER_MS - elapsed
        : elapsed < WORKING_CUE_MAX_MS
          ? WORKING_CUE_MAX_MS - elapsed
          : null;
    if (next !== null) cancelCueCheck = timers.after(next, checkCue);
  };
  /** A request ended: spoken (words count once the voice transcribes them) or typed. */
  const awaitAnswer = (typed: boolean) => {
    waitingSince = timers.now();
    if (typed) heardWords = true;
    checkCue();
  };
  /** An answer started, or the user started talking again. */
  const stopWaiting = () => {
    waitingSince = null;
    heardWords = false;
    checkCue();
  };

  const micOn = () => micRequested && !interrupted;

  const onServerEvent = (event: CeoVoiceServerEvent) => {
    switch (event.type) {
      case "state": {
        processing = event.working === true;
        ready = true;
        if (event.state === "live") reconnects = 0;
        if (event.state !== "asleep") sendingWhileAsleep = false;
        heldWhileAsleep = [];
        setView({
          phase: event.state,
          muted: event.muted,
          note: event.note,
          reconnecting: false,
          ...(event.state === "capped" ? { textFallback: true } : {}),
        });
        flush();
        checkCue();
        return;
      }
      case "audio":
        options.audio.play(event.pcm);
        stopWaiting();
        return;
      case "audio.drop":
        options.audio.clear();
        stopPlaybackReports();
        stopWaiting();
        return;
      case "transcript": {
        if (event.speaker === "assistant") stopWaiting();
        const turn = turnBase + event.turn;
        turnsSeen = Math.max(turnsSeen, turn + 1);
        setView({
          bubbles: appendCeoVoiceTranscript(view.bubbles, {
            turn,
            speaker: event.speaker,
            via: event.via,
            text: event.text,
          }),
        });
        // Noise never gets a transcript, so it never starts the cue.
        if (event.speaker === "user" && event.via === "voice") {
          heardWords = true;
          checkCue();
        }
        return;
      }
      case "card":
        setView({
          card:
            event.threadId === null
              ? null
              : {
                  threadId: event.threadId,
                  briefKey: event.briefKey,
                  ...(event.askId === undefined ? {} : { askId: event.askId }),
                },
        });
        return;
      case "action": {
        stopWaiting();
        actionCount += 1;
        const receivedAtMs = timers.now();
        const action: CeoVoiceAction = {
          key: `${event.actionId ?? event.threadId}:${actionCount}`,
          threadId: event.threadId,
          ...(event.askId === undefined ? {} : { askId: event.askId }),
          title: event.title,
          outcome: event.outcome,
          summary: event.summary,
          actionId: event.outcome === "pending" ? event.actionId : null,
          undoUntilMs:
            event.outcome === "pending" ? undoUntil(event.commitsAt, receivedAtMs) : null,
        };
        setView({ actions: [...view.actions, action].slice(-ACTIONS_KEPT) });
        return;
      }
      case "usage":
        setView({
          usage: {
            sessionSeconds: event.sessionSeconds,
            todaySeconds: event.todaySeconds,
            todayUsd: event.todayUsd,
            capUsd: event.capUsd,
          },
        });
        return;
    }
  };

  const onStreamEnd = (end: CeoVoiceStreamEnd) => {
    closeStream = null;
    ready = false;
    dead = true;
    processing = false;
    queue = queue.filter((entry) => entry.event.type === "typed");
    // What this stream queued must not play over the next one, nor be reported to it.
    options.audio.clear();
    stopPlaybackReports();
    // A spoken request went down with the stream; only a typed one still queued is answered.
    if (queue.length === 0) stopWaiting();
    if (end.kind === "closed") {
      // The server ends the stream itself after `capped`, or when the session is over.
      setView({ phase: view.phase === "capped" ? "capped" : "ended", reconnecting: false });
      checkCue();
      return;
    }
    const textFallback =
      end.reason === "capped" ||
      end.reason === "not_configured" ||
      end.reason === "disabled" ||
      end.reason === "unauthorized";
    const delay = RECONNECT_DELAYS_MS[reconnects];
    if (!textFallback && delay !== undefined) {
      reconnects += 1;
      setView({ phase: "starting", reconnecting: true });
      checkCue();
      cancelReconnect = timers.after(delay, () => {
        cancelReconnect = null;
        if (!closed) connect();
      });
      return;
    }
    setView({
      phase: "ended",
      reconnecting: false,
      failure: { reason: end.reason, message: end.message },
      textFallback,
    });
    checkCue();
  };

  const connect = () => {
    generation += 1;
    const connectedBy = generation;
    sessionId = options.makeSessionId();
    seq = 0;
    ready = false;
    dead = false;
    inFlight = 0;
    turnBase = turnsSeen;
    closeStream = options.transport.connect(
      { voiceSessionId: sessionId, mode: micRequested ? "talk" : "read", source: options.source },
      {
        onEvent: (event) => {
          if (connectedBy === generation && !closed) onServerEvent(event);
        },
        onEnd: (end) => {
          if (connectedBy === generation && !closed) onStreamEnd(end);
        },
      },
    );
  };

  connect();

  return {
    getView: () => view,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    micAudio: (chunk) => {
      // Muted, the server ignores the mic, so nothing goes up and the user's talk is not a request.
      if (closed || !micOn() || chunk.pcm.length === 0) return;
      // The server takes a talking user for a new request; the cue's echo must not look like one.
      const cueEcho = chunk.heardCue === true && !speech.speaking;
      const step = nextSpeech(speech, cueEcho ? { durationMs: chunk.durationMs, level: 0 } : chunk);
      speech = step.state;
      if (step.started) {
        setView({ userSpeaking: true });
        stopWaiting();
      }
      if (step.ended) {
        setView({ userSpeaking: false });
        awaitAnswer(false);
      }
      const entry: Queued = {
        event: cueEcho
          ? { type: "audio", pcm: chunk.pcm, speech: false }
          : { type: "audio", pcm: chunk.pcm },
        audioMs: chunk.durationMs,
      };
      // Asleep, the server keeps only the last moment before speech: send from just before it.
      if (view.phase === "asleep" && !sendingWhileAsleep) {
        heldWhileAsleep = trimAudio([...heldWhileAsleep, entry], PRE_ROLL_MS);
        if (!speech.speaking) return;
        sendingWhileAsleep = true;
        const held = heldWhileAsleep;
        heldWhileAsleep = [];
        for (const queued of held) enqueue(queued);
        return;
      }
      enqueue(entry);
    },
    playbackChanged: (playing) => {
      if (closed) return;
      if (playing) {
        cancelDrained?.();
        cancelDrained = null;
        setView({ playing: true });
        checkCue();
        if (reportedPlaying) return;
        reportedPlaying = true;
        enqueueControl({ type: "playback", playing: true });
        heartbeat();
        return;
      }
      if (cancelDrained !== null) return;
      cancelDrained = timers.after(PLAYBACK_DRAINED_AFTER_MS, () => {
        cancelDrained = null;
        setView({ playing: false });
        checkCue();
        if (!reportedPlaying) return;
        reportedPlaying = false;
        cancelHeartbeat?.();
        cancelHeartbeat = null;
        enqueueControl({ type: "playback", playing: false });
      });
    },
    mute: () => {
      if (closed || !micRequested) return;
      micRequested = false;
      speech = QUIET;
      // Held for a wake, it was said before the mute.
      heldWhileAsleep = [];
      sendingWhileAsleep = false;
      enqueueControl({ type: "mute" });
      setView({ micOn: false, userSpeaking: false });
      stopWaiting();
    },
    unmute: () => {
      if (closed || micRequested) return;
      micRequested = true;
      enqueueControl({ type: "unmute" });
      setView({ micOn: micOn() });
    },
    typed: (text) => {
      const trimmed = text.trim().slice(0, MAX_TYPED_LENGTH);
      // Ended for good: nothing carries it, so no answer will come to wait for.
      if (closed || trimmed === "" || view.phase === "ended" || view.phase === "capped") return;
      enqueueControl({ type: "typed", text: trimmed });
      awaitAnswer(true);
    },
    wake: () => {
      if (closed) return;
      enqueueControl({ type: "wake" });
    },
    audioInterrupted: (next) => {
      if (closed || next === interrupted) return;
      interrupted = next;
      heldWhileAsleep = [];
      speech = QUIET;
      setView({ micOn: micOn(), userSpeaking: false });
      if (next) stopWaiting();
    },
    close: () => {
      if (closed) return;
      closed = true;
      generation += 1;
      for (const cancel of [cancelReconnect, cancelHeartbeat, cancelDrained, cancelCueCheck]) {
        cancel?.();
      }
      queue = [];
      closeStream?.();
      closeStream = null;
      if (cuePlaying) options.audio.setWorkingCue(false);
      options.audio.clear();
      setView({ phase: "ended", working: false, playing: false, reconnecting: false });
    },
  };
}
