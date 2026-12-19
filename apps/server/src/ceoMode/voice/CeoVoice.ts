import {
  CEO_VOICE_SAMPLE_RATE,
  type CeoActResult,
  type CeoAnyCard,
  type CeoCard,
  type CeoCardAction,
  ceoCardId,
  type CeoLine,
  ceoLineCards,
  CeoModeError,
  type CeoVoiceClientEvent,
  type CeoVoiceConnectInput,
  CeoVoiceError,
  type CeoVoiceSendInput,
  type CeoVoiceServerEvent,
  isSecretReference,
  type SettingsSecretValue,
  isCeoFactoryCard,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CeoMode from "../CeoMode.ts";
import * as CeoVoiceClaude from "./CeoVoiceClaude.ts";
import * as CeoVoiceStore from "./CeoVoiceStore.ts";
import { type LiveEnd, type LiveLink, LiveVoiceTransport } from "./LiveVoiceLink.ts";
import type { VoiceAct } from "./voiceActions.ts";
import {
  backendUserContent,
  inert,
  type ThreadMessageText,
  threadMessagesText,
  type VoiceRequest,
  type VoiceTurnText,
} from "./voiceBackendPrompt.ts";
import {
  capReached,
  capSeconds,
  openSessionSeconds,
  roundUsd,
  voiceCostUsd,
  type VoiceSpend,
} from "./voiceCost.ts";
import {
  CEO_VOICE_INSTRUCTIONS,
  cardReadContent,
  EMPTY_TALLY,
  factoryCardHeading,
  followLine,
  HANDED_OFF_INSTRUCTION,
  lineEmptyText,
  resultReadContent,
  resumeMessage,
  spokenCard,
  STOP_READING_INSTRUCTION,
  startedSaying,
  type VoiceActionTally,
} from "./voicePrompts.ts";
import {
  answerFinished,
  CEO_VOICE_MODEL,
  CUT_QUIET_MS,
  decodeClientPcm,
  decodeOutputPcm,
  type LiveServerEvent,
  liveSessionsUrl,
  nextOutputState,
  nextSpeechState,
  OUTPUT_IDLE,
  outputBargeIn,
  outputCut,
  outputCutOver,
  outputDropping,
  outputHold,
  outputOpen,
  outputPlayback,
  outputRelease,
  outputTalkingUntil,
  pcmDurationMs,
  pcmLevel,
  QUIET,
  silencePcm,
} from "./voiceProtocol.ts";
import { makeResultRelay, type RelayStep } from "./voiceRelay.ts";
import { runVoiceTurn, SOMETHING_WENT_WRONG, type VoiceTurnResult } from "./voiceTurn.ts";

/** Hang up after this long with no talking, nothing playing and nothing in flight. */
const IDLE_HANG_UP_MS = 60_000;
const TICK = "200 millis";
/** Mic audio kept while asleep, so the first words survive the reconnect. */
const PRE_ROLL_MS = 800;
/** Mic audio kept while reconnecting after the user started talking. */
const MAX_BUFFERED_MS = 10_000;
/**
 * After an append, how long to wait for the voice to start talking before reading a card. It took
 * up to 1.8 s to start a word-for-word read in testing.
 */
const SPEECH_START_HOLD_MS = 2_500;
/** Quiet after playback ends before a card is read. */
const QUIET_GAP_MS = 400;
/**
 * No card is read this soon after the user stops talking: the voice hands a request on up to
 * about 2 s after the last word, and a card read in between talked over the answer.
 */
const REPLY_WINDOW_MS = 2_000;
const USAGE_EVERY_MS = 10_000;
const SETTINGS_EVERY_MS = 5_000;
const TRANSCRIPT_TURNS = 12;
const HISTORY_LINES = 8;
const PROMPT_MESSAGES = 8;
const READ_MORE_MESSAGES = 40;
const READ_MORE_LENGTH = 16_000;
/** Batches `ceo.voice.send` may run ahead of a missing one before it is skipped. */
const MAX_EARLY_BATCHES = 64;
/** How long later batches wait for a missing one; a client in read-aloud sends few. */
const EARLY_WAIT_MS = 1_000;
/** Events waiting for a client that stopped reading; past this, its assistant audio is dropped. */
const MAX_OUTBOX = 2_000;
/** Client events waiting to be handled; past this, mic audio is dropped. */
const MAX_INBOX = 2_000;
const ACK_DELAY_MS = 800;
/**
 * The hand-off can come before the user's last words are transcribed, mostly after a barge-in.
 * Claude waits until the transcript has been still this long, but never longer than the cap.
 */
const TRANSCRIPT_SETTLE_MS = 300;
const TRANSCRIPT_SETTLE_MAX_MS = 800;
/** The cap instead while nothing of the user's latest words is transcribed yet. */
const TRANSCRIPT_WAIT_MAX_MS = 1_500;
/**
 * Hold a spoken action for a replacement request or correction after mic activity. With no
 * new words or hand-off, the original decision can finish once the mic has been quiet this long.
 */
const INTERRUPT_WAIT_MS = 2_000;
/**
 * D17: the voice's own words between a hand-off and Claude's result never reach the user (it
 * said "Merged." inside the undo window). False relays the voice as it talks and gives it the
 * result to paraphrase.
 */
const HOLD_VOICE_UNTIL_RESULT = true;
/**
 * D17: while a result is read, only the voice's speech whose words are the result's reaches the
 * user. False drops what the voice says after the result goes in until it pauses instead.
 */
const MATCH_RESULT_SPEECH = true;
/**
 * True reads Claude's result word for word at once; false gives it to the voice with its hand-off
 * and reads it `RESULT_READ_WAIT_MS` later if unsaid. At once is 1.3 s faster; without
 * `MATCH_RESULT_SPEECH` it let the end of the voice's own guess through in 3 of 8 requests.
 */
const READ_RESULT_AT_ONCE = true;
const RESULT_READ_WAIT_MS = 1_000;
/** While the voice talks without saying the result, how long to wait before reading it anyway. */
const RESULT_READ_MAX_WAIT_MS = 3_000;
/** Once the voice said the result and paused this long, what it adds is dropped. */
const ANSWER_PAUSE_MS = 1_000;
/** A result the voice has not started saying by then is left to the next card read. */
const ANSWER_WAIT_MS = 10_000;
/** A result not started word for word this long after its read is asked for once more... */
const RESULT_ASK_AGAIN_MS = 4_000;
/** ...when the voice has been quiet this long, so a slow start is not asked over. */
const RESULT_ASK_QUIET_MS = 1_000;
/**
 * Nothing at all from the voice for this long, audio or words: its stream stopped, since it streams
 * silence between answers, so its audio cannot show it quiet. By the clock alone a cut ends, the
 * next card is read and a result asked for again, and what it says next is dropped until it falls
 * silent, in case the stream only stalled: the clock never lets any of its audio through.
 */
const VOICE_GONE_MS = 3_000;
/**
 * The endpoint starts a session only once input audio arrives (with none it never reads, and ends
 * it after 30 s), and wants that input continuous: while the mic is muted, silence goes in instead.
 */
const MUTED_SILENCE_START_MS = 200;
/** The most silence sent at once, after a stall. */
const MUTED_SILENCE_MAX_MS = 1_000;

const REPLACED: CeoActResult = { outcome: "stale", reason: "A newer request replaced it." };
const CARD_MOVED: CeoActResult = {
  outcome: "stale",
  reason: "that card moved on while I was working on it.",
};

type Phase = "connecting" | "live" | "asleep" | "capped" | "ended";

/** One live session's billed time, counted against the cap from opening until it is recorded. */
interface LinkUsage {
  readonly startedAtMs: number;
  reportedSeconds: number;
  endedSeconds: number | null;
}

/** One request on its way through Claude. */
interface Turn {
  readonly card: CeoAnyCard;
  readonly delegationId: string | null;
  readonly via: "voice" | "typed";
  readonly startedAt: number;
  /** Mic activity after the hand-off pauses the action while we listen for a correction. */
  interrupted: boolean;
  /** Last user words included when asking about this request. */
  transcriptVersion: number;
  /** Replaced or decided again: it never acts, and its result is not said. */
  cancelled: boolean;
  /** `ceo.act` was called: it finishes, and Undo covers a change of mind. */
  acting: boolean;
  fiber: Fiber.Fiber<VoiceTurnResult> | null;
}

type Input =
  | { readonly kind: "client"; readonly event: CeoVoiceClientEvent }
  | { readonly kind: "live"; readonly generation: number; readonly event: LiveServerEvent }
  | {
      readonly kind: "opened";
      readonly generation: number;
      readonly link: LiveLink;
      readonly usage: LinkUsage;
    }
  | { readonly kind: "openFailed"; readonly generation: number; readonly error: CeoVoiceError }
  | { readonly kind: "ended"; readonly generation: number; readonly end: LiveEnd }
  | { readonly kind: "line"; readonly line: CeoLine }
  | { readonly kind: "ceoOff"; readonly error: CeoModeError }
  | {
      readonly kind: "turnEnded";
      readonly turn: Turn;
      readonly result: VoiceTurnResult | "cancelled" | "failed";
    }
  | { readonly kind: "tick" };

interface EarlyBatch {
  readonly events: ReadonlyArray<CeoVoiceClientEvent>;
  readonly at: number;
}

interface SessionHandle {
  readonly inbox: Queue.Queue<Input>;
  /** Ends the session now: its stream, its fibers and its live session. */
  readonly stop: Effect.Effect<void>;
  expectedSeq: number;
  readonly early: Map<number, EarlyBatch>;
}

/** CEO mode's voice: one realtime voice session per client, relayed over the WebSocket. */
export class CeoVoice extends Context.Service<
  CeoVoice,
  {
    /** Holds a voice session for as long as the stream is open. See `ceoVoice.ts` in contracts. */
    readonly connect: (
      input: CeoVoiceConnectInput,
    ) => Stream.Stream<CeoVoiceServerEvent, CeoModeError | CeoVoiceError>;
    readonly send: (input: CeoVoiceSendInput) => Effect.Effect<void, CeoVoiceError>;
  }
>()("t3/ceoMode/voice/CeoVoice") {}

const round1 = (value: number) => Math.round(value * 10) / 10;

/** What changes when the card moves on: a thread's state, or the ask's. */
const cardRevision = (card: CeoAnyCard) => (isCeoFactoryCard(card) ? card.cardKey : card.briefKey);

/** The thread an action's notes name: a factory card's are its project's lead thread. */
const cardThread = (card: CeoAnyCard): ThreadId =>
  isCeoFactoryCard(card) ? card.leadThreadId : card.threadId;

function countAction(tally: VoiceActionTally, kind: CeoCardAction["kind"]): VoiceActionTally {
  switch (kind) {
    case "settle":
      return { ...tally, settled: tally.settled + 1 };
    case "snooze":
      return { ...tally, snoozed: tally.snoozed + 1 };
    case "skip":
      return { ...tally, skipped: tally.skipped + 1 };
    case "refresh":
    case "open":
      return tally;
    default:
      return { ...tally, sent: tally.sent + 1 };
  }
}

/** The batches now in `seq` order; a missing one is skipped once later ones waited too long. */
function drainEarly(handle: SessionHandle, nowMs: number): Array<CeoVoiceClientEvent> {
  const ready: Array<CeoVoiceClientEvent> = [];
  for (;;) {
    const batch = handle.early.get(handle.expectedSeq);
    if (batch !== undefined) {
      handle.early.delete(handle.expectedSeq);
      handle.expectedSeq += 1;
      ready.push(...batch.events);
      continue;
    }
    if (handle.early.size === 0) return ready;
    let oldest = Number.POSITIVE_INFINITY;
    for (const waiting of handle.early.values()) oldest = Math.min(oldest, waiting.at);
    if (handle.early.size <= MAX_EARLY_BATCHES && nowMs - oldest < EARLY_WAIT_MS) return ready;
    handle.expectedSeq = Math.min(...handle.early.keys());
  }
}

const make = Effect.gen(function* () {
  const ceoMode = yield* CeoMode.CeoMode;
  const store = yield* CeoVoiceStore.CeoVoiceStore;
  const claude = yield* CeoVoiceClaude.CeoVoiceClaude;
  const transport = yield* LiveVoiceTransport;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // Usage is recorded here, outside any one client's lifetime, so a disconnect cannot lose it.
  const serviceScope = yield* Effect.scope;
  const sessions = new Map<string, SessionHandle>();
  let sessionCount = 0;
  /** Every live session on this server, from opening until its seconds are recorded. */
  const usages = new Set<LinkUsage>();
  /** Seconds recorded for `day`, read from the store when the day changes. */
  let ledger: { readonly day: string; closedSeconds: number } | null = null;

  const localNow = DateTime.nowInCurrentZone.pipe(DateTime.withCurrentZoneLocal);
  const today = localNow.pipe(Effect.map(DateTime.formatIsoDate));
  const nowText = localNow.pipe(
    Effect.map(
      (zoned) =>
        `${DateTime.format(zoned, { dateStyle: "full", timeStyle: "short", locale: "en-US" })} (${DateTime.formatIsoOffset(zoned)})`,
    ),
  );
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

  const usageSeconds = (usage: LinkUsage, nowMs: number) =>
    usage.endedSeconds ??
    openSessionSeconds({
      startedAtMs: usage.startedAtMs,
      nowMs,
      reportedSeconds: usage.reportedSeconds,
    });

  /** Today's spend across every session on this server, recorded and open: what the cap checks. */
  const spend = Effect.fn("CeoVoice.spend")(function* (nowMs: number, capUsd: number) {
    const day = yield* today;
    if (ledger === null || ledger.day !== day) {
      ledger = { day, closedSeconds: (yield* store.day(day)).seconds };
    }
    let openSeconds = 0;
    for (const usage of usages) openSeconds += usageSeconds(usage, nowMs);
    return { closedSeconds: ledger.closedSeconds, openSeconds, capUsd } satisfies VoiceSpend;
  });

  /** A closed session's seconds move from open to recorded in one step: counted once, never lost. */
  const recordClosed = (usage: LinkUsage, day: string, seconds: number) => {
    usages.delete(usage);
    if (ledger !== null && ledger.day === day) ledger.closedSeconds += seconds;
    else ledger = null;
  };

  /** The key a setting holds or names; empty when it cannot be read. */
  const readKey = Effect.fn("CeoVoice.readKey")(
    function* (source: SettingsSecretValue) {
      // A vault that locked since the last session must not authorize a new one.
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      return yield* requireSettingsSecret(resolver, source);
    },
    Effect.orElseSucceed(() => ""),
  );

  const recentMessages = (threadId: ThreadId, limit: number) =>
    projections.getThreadRecords(threadId, ["messages"], { recentMessageLimit: limit }).pipe(
      Effect.map(({ messages }) =>
        messages.flatMap((message): Array<ThreadMessageText> =>
          (message.role === "user" || message.role === "assistant") &&
          !message.streaming &&
          message.text.trim() !== ""
            ? [{ role: message.role, text: message.text }]
            : [],
        ),
      ),
      Effect.orElseSucceed((): ReadonlyArray<ThreadMessageText> => []),
    );

  const readThreadMore = (card: CeoCard, what: string) =>
    recentMessages(card.threadId, READ_MORE_MESSAGES).pipe(
      Effect.map((messages) => {
        const brief = card.brief.status === "ready" ? card.brief.brief : null;
        const looseEnds =
          brief === null || brief.looseEnds.length === 0
            ? ""
            : `Loose ends:\n${brief.looseEnds
                .map(
                  (end) =>
                    `- ${end.what} (checked: ${end.evidence}${end.coveredBy === null ? "" : `; covered by ${end.coveredBy}`})`,
                )
                .join("\n")}`;
        const unverified =
          brief === null || brief.unverified.length === 0
            ? ""
            : `Not checked: ${brief.unverified.join("; ")}`;
        return inert(
          [
            `Looking for: ${what}`,
            looseEnds,
            unverified,
            `Messages:\n${threadMessagesText(messages, READ_MORE_LENGTH)}`,
          ]
            .filter((part) => part !== "")
            .join("\n\n"),
        );
      }),
    );

  const readMore = (card: CeoAnyCard, what: string) =>
    isCeoFactoryCard(card)
      ? // A factory card has no thread to read: its whole text is all there is.
        Effect.succeed(
          inert(
            [
              `Looking for: ${what}`,
              `${factoryCardHeading(card)}: ${card.title}`,
              card.body,
              card.pullRequestUrl ?? "",
              ...card.tasks.map((task) => `- ${task.title} (${task.kind})`),
            ]
              .filter((part) => part !== "")
              .join("\n\n"),
          ),
        )
      : readThreadMore(card, what);

  const startSession = Effect.fn("CeoVoice.startSession")(function* (init: {
    readonly id: string;
    readonly muted: boolean;
    readonly source: "web" | "mobile";
    readonly voice: string;
    readonly capUsd: number;
  }) {
    const inbox = yield* Queue.unbounded<Input>();
    const outbox = yield* Queue.unbounded<
      CeoVoiceServerEvent,
      CeoModeError | CeoVoiceError | Cause.Done
    >();
    const scope = yield* Scope.make();
    const turnLock = yield* Semaphore.make(1);
    const startedAt = yield* Clock.currentTimeMillis;
    // Unique on this server: a client reconnecting with the same id must never reuse an action id.
    const actionPrefix = `voice-${++sessionCount}-${startedAt}`;

    let phase: Phase = "connecting";
    let closing = false;
    let shutDown = false;
    let muted = init.muted;
    let silenceSentAt = 0;
    let note: string | null = null;
    let generation = 0;
    let everOpened = false;
    let openFailures = 0;
    let link: LiveLink | null = null;
    let linkUsage: LinkUsage | null = null;
    /** Every link opened and not yet ended, so a shutdown can close one that is still opening. */
    const openLinks = new Set<LiveLink>();
    let sessionClosedSeconds = 0;
    let capUsd = init.capUsd;
    let voice = init.voice;
    let endAfterClose = false;
    let eventCount = 0;
    let actionCount = 0;
    let speech = QUIET;
    let lastSpeechStartAt = 0;
    let lastSpeechEndAt = 0;
    let buffered: Array<{ readonly pcm: string; readonly ms: number }> = [];
    let keepEverything = false;
    let output = OUTPUT_IDLE;
    /** The output is held after the voice said a result, not for a hand-off. */
    let answerHeld = false;
    let holdUntil = 0;
    /** Claude's latest result, until the voice is heard saying it and pauses. */
    let answer: {
      readonly text: string;
      readonly shown: boolean;
      readonly since: number;
      heard: string;
      said: boolean;
      /** Sent as a word-for-word read. */
      read: boolean;
      reads: number;
      readAt: number;
    } | null = null;
    /** Which of the voice's words while a result is read are the result's; see `MATCH_RESULT_SPEECH`. */
    const relay = makeResultRelay();
    /** The endpoint places its transcript on a timeline; without that, results are not matched. */
    let timedTranscript = true;
    /** This endpoint session was told how to behave at a hand-off; it keeps appended instructions. */
    let toldHandOff = false;
    /** Background for a reconnected session, sent as soon as it starts. */
    let resumeNote: string | null = null;
    let lastActivity = startedAt;
    /** When the voice last sent anything, audio or words; see `VOICE_GONE_MS`. */
    let voiceSentAt = startedAt;
    let lastUserTranscriptAt = 0;
    let lastUsageEmit = 0;
    let lastSettingsRead = startedAt;
    const activeTurns = new Set<Turn>();
    /** When this session last acted on each thread, so an older request on it does not act too. */
    const actedOn = new Map<string, number>();
    const waitingResults: Array<{ text: string; shown: boolean }> = [];
    const transcript: Array<{
      speaker: VoiceTurnText["speaker"];
      via: VoiceTurnText["via"];
      text: string;
    }> = [];
    let turnNumber = -1;
    let lastTurnKey = "";
    let line: CeoLine | null = null;
    // The visible card accepts requests even when the microphone or a previous answer holds up audio.
    let currentCard: CeoAnyCard | null = null;
    let pendingRead: "new" | "update" | null = null;
    // Undefined until speech starts. Null means the user began speaking with an empty line.
    let speechCard: CeoAnyCard | null | undefined;
    let transcriptVersion = 0;
    let lineEmptyPending = false;
    const history: Array<string> = [];
    let tally: VoiceActionTally = EMPTY_TALLY;
    const deliveries = new Map<string, { threadId: ThreadId; kind: CeoCardAction["kind"] }>();
    const deliveryWarnings: string[] = [];
    const messages = new Map<string, ReadonlyArray<ThreadMessageText>>();

    const nextId = (prefix: string) => `${prefix}_${++eventCount}`;
    const emit = (event: CeoVoiceServerEvent) =>
      Effect.suspend(() =>
        // A client that stopped reading would hold every chunk; it can miss audio, not events.
        event.type === "audio" && Queue.sizeUnsafe(outbox) >= MAX_OUTBOX
          ? Effect.void
          : Queue.offer(outbox, event).pipe(Effect.asVoid),
      );
    const emitState = Effect.suspend(() =>
      phase === "ended"
        ? Effect.void
        : emit({ type: "state", state: phase, muted, note, working: activeTurns.size > 0 }),
    );
    const linkSeconds = (nowMs: number) =>
      link === null || linkUsage === null ? 0 : usageSeconds(linkUsage, nowMs);
    const emitUsage = Effect.fn("CeoVoice.emitUsage")(function* (nowMs: number) {
      lastUsageEmit = nowMs;
      const spent = yield* spend(nowMs, capUsd);
      const total = spent.closedSeconds + spent.openSeconds;
      // An unreadable day counts as spent; the client gets the cap, not a number JSON drops.
      const shown = Number.isFinite(total) ? total : capSeconds(capUsd);
      yield* emit({
        type: "usage",
        sessionSeconds: round1(sessionClosedSeconds + linkSeconds(nowMs)),
        todaySeconds: round1(shown),
        todayUsd: roundUsd(voiceCostUsd(shown)),
        capUsd,
      });
    });
    const sendLive = (event: Readonly<Record<string, unknown>>) =>
      link === null ? Effect.void : link.send(event);

    const addTranscript = (speaker: "user" | "assistant", via: "voice" | "typed", text: string) => {
      const key = `${speaker}:${via}`;
      const last = transcript.at(-1);
      if (key !== lastTurnKey || last === undefined) {
        turnNumber += 1;
        lastTurnKey = key;
        transcript.push({ speaker, via, text });
        if (transcript.length > TRANSCRIPT_TURNS) transcript.shift();
      } else {
        last.text += text;
      }
      return emit({ type: "transcript", turn: turnNumber, speaker, via, text });
    };

    /** Marks a new card in what Claude reads, so words about the last card never act on this one. */
    const markCard = (card: CeoAnyCard) => {
      transcript.push({
        speaker: "card",
        via: "voice",
        text: isCeoFactoryCard(card) ? `${factoryCardHeading(card)}: ${card.title}` : card.title,
      });
      if (transcript.length > TRANSCRIPT_TURNS) transcript.shift();
      lastTurnKey = "card";
    };

    const voiceGone = (nowMs: number) => nowMs - voiceSentAt >= VOICE_GONE_MS;

    /**
     * A cut ends once the voice has been quiet long enough, by its audio and its transcript; or,
     * its stream stopped, as a drop of what it says next until it falls silent.
     */
    const endCut = (nowMs: number) => {
      output = outputCutOver(output, relay.quietFor(), speech.speaking);
      if (output.cut && !speech.speaking && voiceGone(nowMs)) {
        output = { ...output, cut: false, droppingSince: nowMs };
      }
    };

    /** Sends Claude's result the way cards go in: quiet context asking for a word-for-word read. */
    const readAnswer = Effect.fn("CeoVoice.readAnswer")(function* (nowMs: number) {
      if (answer === null) return;
      answer.read = true;
      answer.reads += 1;
      answer.readAt = nowMs;
      holdUntil = Math.max(holdUntil, nowMs + SPEECH_START_HOLD_MS);
      yield* Effect.logInfo("CEO mode voice read the result word for word", {
        waitedMs: nowMs - answer.since,
        reads: answer.reads,
      });
      yield* sendLive({
        type: "session.thinking.append",
        event_id: nextId("result"),
        delegation_id: null,
        content: resultReadContent(answer.text),
      });
    });

    const showResult = (text: string) => {
      lastTurnKey = "";
      return addTranscript("assistant", "voice", text);
    };

    /** Says a backend result; kept until the voice is live again. */
    const say = Effect.fn("CeoVoice.say")(function* (
      content: string,
      delegationId: string | null,
      nowMs: number,
      showText: boolean | "already-shown" = false,
    ) {
      if (showText === true) yield* showResult(content);
      if (link === null) {
        waitingResults.push({ text: content, shown: !!showText });
        return;
      }
      holdUntil = Math.max(holdUntil, nowMs + SPEECH_START_HOLD_MS);
      if (HOLD_VOICE_UNTIL_RESULT) {
        answer = {
          text: content,
          shown: !!showText,
          since: nowMs,
          heard: "",
          said: false,
          read: false,
          reads: 0,
          readAt: nowMs,
        };
        if (MATCH_RESULT_SPEECH && timedTranscript && relay.start(content)) {
          output = outputOpen(output);
        } else {
          output = outputRelease(output, nowMs);
        }
        answerHeld = false;
        // A typed request has no guess of the voice's to wait out, so its result is read at once.
        if (READ_RESULT_AT_ONCE || delegationId === null) return yield* readAnswer(nowMs);
      }
      yield* sendLive({
        type: "session.commentary.append",
        event_id: nextId("commentary"),
        delegation_id: delegationId,
        content,
      });
    });

    /** Plays a result the relay let through, as the output relay would any other speech. */
    const relayStep = Effect.fn("CeoVoice.relayStep")(function* (step: RelayStep, nowMs: number) {
      for (const chunk of step.play) {
        const next = nextOutputState(output, chunk, nowMs, speech.speaking);
        output = next.state;
        if (next.relay) yield* emit({ type: "audio", pcm: chunk.pcm });
      }
      if (step.shown === "") return;
      if (answer !== null) answer.said = true;
      if (!answer?.shown) yield* addTranscript("assistant", "voice", step.shown);
    });

    /** What the voice said while a result was matched, and whether the result was in it word for word. */
    const logRelay = (said: boolean, why: string) =>
      answer === null || !relay.matching
        ? Effect.void
        : Effect.logInfo(
            said
              ? "CEO mode voice said the result word for word"
              : "CEO mode voice did not say the result word for word",
            { why, result: answer.text, ...relay.heard() },
          );

    /**
     * The user talked over the voice. Over a result being checked or what the voice says after
     * one, all of what it still says is cut, pauses and all: none of it may be heard.
     */
    const bargeIn = Effect.fn("CeoVoice.bargeIn")(function* (nowMs: number, cut: boolean) {
      output = outputBargeIn(output, nowMs);
      if (cut) output = outputCut(output);
      answerHeld = false;
      answer = null;
      relay.stop();
      yield* emit({ type: "audio.drop" });
    });

    /**
     * Typing over a read stops it like talking over it: the client drops what is queued, the voice
     * is told to stop, and what it still says is held until Claude's result.
     */
    const typedOver = Effect.fn("CeoVoice.typedOver")(function* (nowMs: number) {
      yield* bargeIn(nowMs, relay.matching || answerHeld);
      if (HOLD_VOICE_UNTIL_RESULT) output = outputHold(output, nowMs);
      yield* sendLive({
        type: "session.instructions.append",
        event_id: nextId("stop"),
        delegation_id: null,
        content: STOP_READING_INSTRUCTION,
      });
    });

    /** Keeps the endpoint's input going while muted: silence for the time since the last batch. */
    const feedSilence = Effect.fn("CeoVoice.feedSilence")(function* (nowMs: number) {
      const ms = Math.min(nowMs - silenceSentAt, MUTED_SILENCE_MAX_MS);
      if (ms <= 0) return;
      silenceSentAt = nowMs;
      yield* sendLive({ type: "session.input_audio.append", audio: silencePcm(ms) });
    });

    const quiet = (nowMs: number) =>
      activeTurns.size === 0 &&
      // A result still waiting for its word-for-word read goes before any card.
      (answer === null || answer.said || answer.read) &&
      // A result being checked is said, or given up, before any card is read over it.
      !relay.matching &&
      // Dropped and held words never advance the output's timing, so the voice's own count
      // decides, as long as a cut takes to end, and a word counts from its transcript on; or
      // the clock, once its stream stopped.
      (!outputDropping(output) || relay.quietFor() >= CUT_QUIET_MS || voiceGone(nowMs)) &&
      !speech.speaking &&
      nowMs >= holdUntil &&
      nowMs >= outputTalkingUntil(output) + QUIET_GAP_MS;

    /** Closes and records a link once it ended, however it ended: by a close, the endpoint or a drop. */
    const watch = Effect.fn("CeoVoice.watch")(function* (
      opened: LiveLink,
      gen: number,
      usage: LinkUsage,
    ) {
      yield* Effect.gen(function* () {
        const end = yield* opened.ended;
        yield* opened.close;
        openLinks.delete(opened);
        const endedAt = yield* Clock.currentTimeMillis;
        const seconds = end.seconds ?? Math.max(0, endedAt - usage.startedAtMs) / 1_000;
        usage.endedSeconds = seconds;
        const closedDay = yield* today;
        yield* store.addSession(closedDay, seconds, iso(endedAt));
        recordClosed(usage, closedDay, seconds);
        sessionClosedSeconds += seconds;
        yield* Effect.logInfo("CEO mode voice session closed", {
          liveSessionId: opened.sessionId,
          seconds,
          reason: end.reason,
        });
        yield* Queue.offer(inbox, { kind: "ended", generation: gen, end });
      }).pipe(Effect.forkIn(serviceScope));
    });

    /** The last exchange, so a new session can follow on; typed text never reaches the voice. */
    const resumeItems = () => {
      const lastUser = transcript
        .findLast((turn) => turn.speaker === "user" && turn.via === "voice")
        ?.text.trim();
      const lastAssistant = transcript
        .findLast((turn) => turn.speaker === "assistant")
        ?.text.trim();
      return [
        ...(lastUser
          ? [{ type: "message", role: "user", content: [{ type: "input_text", text: lastUser }] }]
          : []),
        ...(lastAssistant
          ? [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: lastAssistant }],
              },
            ]
          : []),
      ];
    };

    const hangUp = Effect.fn("CeoVoice.hangUp")(function* (
      nowMs: number,
      nextPhase: "asleep" | "capped",
    ) {
      phase = nextPhase;
      speechCard = undefined;
      speech = QUIET;
      buffered = [];
      keepEverything = false;
      output = OUTPUT_IDLE;
      answerHeld = false;
      answer = null;
      relay.reset();
      yield* emitState;
      // Before the link is dropped: its seconds count only once the close records them.
      yield* emitUsage(nowMs);
      const closingLink = link;
      link = null;
      if (closingLink !== null) yield* closingLink.close.pipe(Effect.forkIn(scope));
    });

    /** Stops requests that have not acted; one that has acted finishes, and Undo covers it. */
    const cancelTurns = (which: (turn: Turn) => boolean) =>
      Effect.forEach(
        [...activeTurns],
        (turn) => {
          if (turn.acting || turn.cancelled || !which(turn)) return Effect.void;
          turn.cancelled = true;
          return turn.fiber === null
            ? Effect.void
            : Fiber.interrupt(turn.fiber).pipe(Effect.forkIn(scope), Effect.asVoid);
        },
        { discard: true },
      );

    const stopForCap = Effect.fn("CeoVoice.stopForCap")(function* (nowMs: number) {
      note = `Voice stopped for today: it reached the $${capUsd} daily cap. Text mode until tomorrow.`;
      yield* cancelTurns(() => true);
      const hadLink = link !== null;
      endAfterClose = true;
      yield* hangUp(nowMs, "capped");
      if (!hadLink) {
        phase = "ended";
        yield* Queue.end(outbox);
      }
    });

    const openLink = Effect.fn("CeoVoice.openLink")(function* (resume: boolean) {
      generation += 1;
      const gen = generation;
      const nowMs = yield* Clock.currentTimeMillis;
      // Other sessions spend from the same day; a session waking up checks before it bills.
      if (capReached(yield* spend(nowMs, capUsd))) return yield* stopForCap(nowMs);
      phase = "connecting";
      yield* emitState;
      const settings = yield* serverSettings.getSettings.pipe(Effect.option);
      // A cleared or broken endpoint stops here: never the old address with a key meant for a new one.
      const url = Option.isSome(settings)
        ? liveSessionsUrl(settings.value.ceoVoice.endpointUrl)
        : null;
      if (Option.isSome(settings)) voice = settings.value.ceoVoice.voice;
      const apiKey = Option.isSome(settings) ? yield* readKey(settings.value.ceoVoice.apiKey) : "";
      const input = resume ? resumeItems() : [];
      resumeNote = resume
        ? resumeMessage({
            history: history.slice(-HISTORY_LINES),
            card: currentCard === null ? null : spokenCard(currentCard),
            cardIsNew: pendingRead === "new",
          })
        : null;
      const session = {
        model: CEO_VOICE_MODEL,
        instructions: CEO_VOICE_INSTRUCTIONS,
        audio: {
          format: { type: "audio/pcm", rate: CEO_VOICE_SAMPLE_RATE },
          output: { voice },
        },
        // The backend's result is the only confirmation; the automatic one guessed and was sometimes wrong.
        delegation: { type: "client", acknowledgement_delay_ms: ACK_DELAY_MS },
        ...(input.length > 0 ? { input } : {}),
      };
      const usage: LinkUsage = { startedAtMs: nowMs, reportedSeconds: 0, endedSeconds: null };
      usages.add(usage);
      yield* Effect.uninterruptibleMask((restore) =>
        (url === null || apiKey === ""
          ? Effect.fail(new CeoVoiceError({ reason: "not_configured" }))
          : restore(
              transport.open({
                url,
                apiKey,
                session,
                onEvent: (event) =>
                  Queue.offer(inbox, { kind: "live", generation: gen, event }).pipe(Effect.asVoid),
              }),
            )
        ).pipe(
          Effect.tap((opened) =>
            Effect.sync(() => openLinks.add(opened)).pipe(
              Effect.andThen(watch(opened, gen, usage)),
            ),
          ),
          Effect.matchEffect({
            onFailure: (error) =>
              Effect.sync(() => usages.delete(usage)).pipe(
                Effect.andThen(Queue.offer(inbox, { kind: "openFailed", generation: gen, error })),
              ),
            onSuccess: (opened) =>
              Queue.offer(inbox, { kind: "opened", generation: gen, link: opened, usage }),
          }),
          // Interrupted while opening: nothing was opened, so nothing is billed.
          Effect.onError(() => Effect.sync(() => usages.delete(usage))),
        ),
      ).pipe(Effect.forkIn(scope));
    });

    const reconnect = Effect.fn("CeoVoice.reconnect")(function* (why: string) {
      if (phase !== "asleep" || closing) return;
      yield* Effect.logDebug("CEO mode voice reconnecting", { why });
      yield* openLink(true);
    });

    const messagesFor = (card: CeoAnyCard) => {
      if (isCeoFactoryCard(card)) return Effect.succeed<ReadonlyArray<ThreadMessageText>>([]);
      const key = `${card.threadId}|${card.briefKey}`;
      const cached = messages.get(key);
      if (cached !== undefined) return Effect.succeed(cached);
      return recentMessages(card.threadId, PROMPT_MESSAGES).pipe(
        Effect.tap((found) =>
          Effect.sync(() => {
            if (messages.size > 20) messages.clear();
            messages.set(key, found);
          }),
        ),
      );
    };

    /** Waits for the user's latest words to be transcribed, so Claude never gets an older request. */
    const settleTranscript = Effect.gen(function* () {
      const handedOffAt = yield* Clock.currentTimeMillis;
      for (;;) {
        const at = yield* Clock.currentTimeMillis;
        const heardLatest = lastUserTranscriptAt >= lastSpeechStartAt;
        if (heardLatest && at - lastUserTranscriptAt >= TRANSCRIPT_SETTLE_MS) return;
        const cap = heardLatest ? TRANSCRIPT_SETTLE_MAX_MS : TRANSCRIPT_WAIT_MAX_MS;
        if (at - handedOffAt >= cap) return;
        yield* Effect.sleep("50 millis");
      }
    });

    const stillShowing = (card: CeoAnyCard) =>
      currentCard !== null &&
      ceoCardId(currentCard) === ceoCardId(card) &&
      cardRevision(currentCard) === cardRevision(card) &&
      !(currentCard.skipped && !card.skipped);

    const cardMovedOn = (turn: Turn) =>
      !stillShowing(turn.card) || (actedOn.get(ceoCardId(turn.card)) ?? -1) >= turn.startedAt;

    /** Acts once, only for a request that still stands, on the card it was about. */
    const actFor = Effect.fn("CeoVoice.actFor")(function* (turn: Turn, act: VoiceAct) {
      // A correction can arrive after the decision, while we are still listening.
      while (turn.interrupted && !turn.cancelled) yield* Effect.sleep("50 millis");
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (turn.cancelled) return REPLACED;
          if (cardMovedOn(turn)) return CARD_MOVED;
          turn.acting = true;
          const { card } = turn;
          const clientActionId = `${actionPrefix}:${++actionCount}`;
          const result = !isCeoFactoryCard(card)
            ? yield* ceoMode.act({
                threadId: card.threadId,
                briefKey: card.briefKey,
                action: act.action,
                via: turn.via,
                source: init.source,
                clientActionId,
              })
            : act.factory === undefined
              ? CARD_MOVED
              : yield* ceoMode.factoryAct({
                  askId: card.askId,
                  cardKey: card.cardKey,
                  action: act.factory,
                  via: turn.via,
                  source: init.source,
                  clientActionId,
                });
          if (result.outcome !== "stale") {
            actedOn.set(ceoCardId(card), yield* Clock.currentTimeMillis);
          }
          return result;
        }),
      );
    });

    const runTurn = Effect.fn("CeoVoice.runTurn")(function* (turn: Turn, request: VoiceRequest) {
      if (request.kind === "voice") yield* settleTranscript;
      const nowMs = yield* Clock.currentTimeMillis;
      const { card } = turn;
      const now = yield* nowText;
      const recent = yield* messagesFor(card);
      turn.transcriptVersion = transcriptVersion;
      const userContent = backendUserContent({
        now,
        history: history.slice(-HISTORY_LINES),
        card,
        messages: recent,
        turns: [...transcript],
        request,
      });
      const result = yield* runVoiceTurn(
        {
          ask: claude.ask,
          readMore: (what) => readMore(card, what),
          act: (act) => actFor(turn, act),
        },
        { card, userContent, nowMs },
      );
      const acted = result.acted;
      // Recorded before the next request starts, so it never repeats this one.
      if (acted !== null && acted.result.outcome !== "stale") {
        const kind = acted.act.action.kind;
        if (acted.result.outcome === "pending") {
          history.push(
            `On "${card.title}" (pending, delivery unconfirmed): ${acted.result.summary}`,
          );
          deliveries.set(acted.result.actionId, { threadId: cardThread(card), kind });
        } else {
          history.push(`On "${card.title}": ${acted.act.readback}`);
          tally = countAction(tally, kind);
        }
      }
      yield* Effect.logInfo("CEO mode voice turn", {
        via: turn.via,
        claudeMs: result.calls.map((call) => call.ms),
        route: result.calls.map((call) => call.route),
        acted: acted?.act.action.kind ?? null,
        outcome: acted?.result.outcome ?? null,
        failure: result.failure,
      });
      return result;
    });

    const startTurn = Effect.fn("CeoVoice.startTurn")(function* (
      request: VoiceRequest,
      delegationId: string | null,
      nowMs: number,
      card: CeoAnyCard | null = currentCard,
    ) {
      if (card === null) {
        return yield* say(
          "There is no card right now; nothing changed.",
          delegationId,
          nowMs,
          true,
        );
      }
      if (!stillShowing(card)) {
        return yield* say("That card moved on. Nothing changed.", delegationId, nowMs, true);
      }
      const turn: Turn = {
        card,
        delegationId,
        via: request.kind === "typed" ? "typed" : "voice",
        startedAt: nowMs,
        interrupted: false,
        transcriptVersion,
        cancelled: false,
        acting: false,
        fiber: null,
      };
      activeTurns.add(turn);
      if (activeTurns.size === 1) yield* emitState;
      turn.fiber = yield* turnLock
        .withPermits(1)(runTurn(turn, request))
        .pipe(
          // However it ends, the session hears of it: a defect must not leave it busy forever.
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Queue.offer(inbox, { kind: "turnEnded", turn, result: exit.value })
              : Cause.hasInterruptsOnly(exit.cause)
                ? Queue.offer(inbox, { kind: "turnEnded", turn, result: "cancelled" })
                : Effect.logWarning("CEO mode voice turn failed", { cause: exit.cause }).pipe(
                    Effect.andThen(
                      Queue.offer(inbox, { kind: "turnEnded", turn, result: "failed" }),
                    ),
                  ),
          ),
          Effect.forkIn(scope),
        );
    });

    const present = Effect.fn("CeoVoice.present")(function* (nowMs: number) {
      if (phase !== "live" || link === null || !quiet(nowMs)) return;
      // A result the voice never said goes first, so it is not lost to what comes next.
      const unsaid = answer !== null && !answer.said && !answer.shown ? answer.text : null;
      const warning = deliveryWarnings.shift();
      if (warning !== undefined) return yield* say(warning, null, nowMs, true);
      if (pendingRead !== null && currentCard !== null) {
        const card = currentCard;
        const kind = pendingRead;
        pendingRead = null;
        const spoken = spokenCard(card);
        holdUntil = nowMs + SPEECH_START_HOLD_MS;
        lastActivity = nowMs;
        answer = null;
        // Quiet as long as a cut takes to end, what the voice said before is over; quiet only by
        // the clock, what it says next is dropped until it falls silent.
        const stalled = outputDropping(output) && relay.quietFor() < CUT_QUIET_MS;
        output = outputOpen(output);
        if (stalled) output = { ...output, droppingSince: nowMs };
        answerHeld = false;
        // Quiet context asking for a word-for-word read, never an instruction; see CEO_VOICE_INSTRUCTIONS.
        yield* sendLive({
          type: "session.thinking.append",
          event_id: nextId("card"),
          delegation_id: null,
          content: cardReadContent(spoken, kind, unsaid),
        });
        yield* messagesFor(card).pipe(Effect.forkIn(scope));
        return;
      }
      if (lineEmptyPending && !line?.pending.some((action) => deliveries.has(action.actionId))) {
        lineEmptyPending = false;
        if (line?.checking?.length && answer?.shown) return;
        const empty = line?.checking?.length
          ? "I’m checking for updates."
          : lineEmptyText(tally, line?.working ?? 0);
        answer = null;
        yield* say(unsaid === null ? empty : `${unsaid} ${empty}`, null, nowMs);
      }
    });

    const onLine = Effect.fn("CeoVoice.onLine")(function* (next: CeoLine) {
      const first = line === null;
      line = next;
      // Pending includes the undo window. Silence or removal from the queue cannot confirm a send.
      for (const note of next.notes) {
        if (!note.actionId) continue;
        const entry = deliveries.get(note.actionId);
        if (!entry || entry.threadId !== note.threadId) continue;
        deliveries.delete(note.actionId);
        history.push(`On "${note.title}" (${note.kind}): ${note.text}`);
        if (note.kind === "sent") tally = countAction(tally, entry.kind);
        if (note.kind === "stale" || note.kind === "failed") {
          deliveryWarnings.push(
            note.kind === "stale" ? note.text : `The action failed on "${note.title}".`,
          );
        }
      }
      const showing = currentCard;
      const step = followLine(showing, ceoLineCards(next));
      if (step.kind === "empty") {
        currentCard = null;
        pendingRead = null;
        if (showing !== null) yield* emit({ type: "card", threadId: null, briefKey: null });
        lineEmptyPending ||= showing !== null || first;
        return;
      }
      currentCard = step.card;
      if (step.kind === "same") return;
      lineEmptyPending = false;
      pendingRead = pendingRead === "new" ? "new" : step.kind;
      if (
        step.kind === "new" ||
        showing === null ||
        cardRevision(showing) !== cardRevision(step.card)
      ) {
        markCard(step.card);
        yield* emit(
          isCeoFactoryCard(step.card)
            ? {
                type: "card",
                threadId: step.card.leadThreadId,
                briefKey: step.card.cardKey,
                askId: step.card.askId,
              }
            : { type: "card", threadId: step.card.threadId, briefKey: step.card.briefKey },
        );
      }
      if (step.kind === "new") yield* reconnect("card");
    });

    const pauseVoiceTurns = () => {
      for (const turn of activeTurns) {
        if (turn.via === "voice" && !turn.acting && !turn.cancelled) turn.interrupted = true;
      }
    };

    const onClient = Effect.fn("CeoVoice.onClient")(function* (
      event: CeoVoiceClientEvent,
      nowMs: number,
    ) {
      // Capped or ended: the stream is closing, and nothing new starts.
      if (phase === "capped" || phase === "ended") return;
      switch (event.type) {
        case "audio": {
          // Read-aloud ignores the mic entirely: it neither keeps the session awake nor holds cards.
          if (muted) return;
          const bytes = decodeClientPcm(event.pcm);
          if (bytes === null) return;
          const ms = pcmDurationMs(bytes.length);
          const step = nextSpeechState(speech, {
            durationMs: ms,
            level: pcmLevel(bytes),
            ...(event.speech === undefined ? {} : { hint: event.speech }),
          });
          speech = step.state;
          if (speech.speaking) lastActivity = nowMs;
          if (step.started) {
            lastSpeechStartAt = nowMs;
            // A pause inside one request must not retarget the first words to another card.
            if (speechCard === undefined || nowMs - lastSpeechEndAt > REPLY_WINDOW_MS) {
              speechCard = currentCard;
            }
            // Over a result being checked or what the voice says after one, all of it is cut;
            // its reply to the user is heard. Only a hand-off's hold stays.
            const cut = relay.matching || answerHeld;
            const talkedOver = cut || outputTalkingUntil(output) > nowMs;
            answer = null;
            relay.stop();
            pauseVoiceTurns();
            if (phase === "live" && link !== null && talkedOver) yield* bargeIn(nowMs, cut);
          }
          if (step.ended) {
            lastSpeechEndAt = nowMs;
            holdUntil = Math.max(holdUntil, nowMs + REPLY_WINDOW_MS);
          }
          if (phase === "live" && link !== null) {
            yield* sendLive({ type: "session.input_audio.append", audio: event.pcm });
            return;
          }
          buffered.push({ pcm: event.pcm, ms });
          const limit = keepEverything ? MAX_BUFFERED_MS : PRE_ROLL_MS;
          let total = buffered.reduce((sum, chunk) => sum + chunk.ms, 0);
          while (total > limit && buffered.length > 1) total -= buffered.shift()?.ms ?? 0;
          if (phase === "asleep" && step.started) {
            keepEverything = true;
            yield* reconnect("speech");
          }
          return;
        }
        case "mute":
        case "unmute": {
          muted = event.type === "mute";
          if (muted) silenceSentAt = nowMs;
          lastActivity = nowMs;
          if (muted && speech.speaking) lastSpeechEndAt = nowMs;
          if (muted) speech = QUIET;
          yield* sendLive({
            type: `session.input_audio.${event.type}`,
            event_id: nextId(event.type),
          });
          yield* emitState;
          if (!muted) yield* reconnect("unmute");
          return;
        }
        case "typed": {
          lastActivity = nowMs;
          yield* addTranscript("user", "typed", event.text);
          // Held words after a result count too: the voice may still be saying them.
          if (
            phase === "live" &&
            (relay.matching ||
              ((answerHeld || output.cut) && relay.quietFor() < CUT_QUIET_MS) ||
              nowMs < outputTalkingUntil(output) + QUIET_GAP_MS)
          ) {
            yield* typedOver(nowMs);
          }
          yield* startTurn({ kind: "typed", text: event.text }, null, nowMs);
          yield* reconnect("typed");
          return;
        }
        case "wake": {
          lastActivity = nowMs;
          yield* reconnect("wake");
          return;
        }
        case "playback": {
          if (event.playing) lastActivity = nowMs;
          output = outputPlayback(output, event.playing, nowMs);
          return;
        }
      }
    });

    const onLive = Effect.fn("CeoVoice.onLive")(function* (event: LiveServerEvent, nowMs: number) {
      switch (event.type) {
        case "session.output_audio.delta": {
          const bytes = decodeOutputPcm(event.delta);
          const chunk = {
            pcm: event.delta,
            durationMs: pcmDurationMs(bytes.length),
            level: pcmLevel(bytes),
          };
          endCut(nowMs);
          voiceSentAt = nowMs;
          const checked = relay.audio(chunk, nowMs);
          if (checked !== null) return yield* relayStep(checked, nowMs);
          const step = nextOutputState(output, chunk, nowMs, speech.speaking);
          output = step.state;
          // Held too long, the hold became a cut: nothing is held after a result any more.
          if (output.heldSince === null) answerHeld = false;
          if (step.relay) yield* emit({ type: "audio", pcm: event.delta });
          return;
        }
        case "session.input_transcript.delta": {
          lastActivity = nowMs;
          lastUserTranscriptAt = nowMs;
          if (speechCard === undefined) speechCard = currentCard;
          if (event.delta.trim() !== "") {
            transcriptVersion += 1;
            // A quiet correction may be transcribed without tripping the local speech detector.
            pauseVoiceTurns();
          }
          yield* addTranscript("user", "voice", event.delta);
          return;
        }
        case "session.output_transcript.delta": {
          endCut(nowMs);
          voiceSentAt = nowMs;
          if (event.start_ms === undefined || event.end_ms === undefined) {
            timedTranscript = false;
            relay.untimedText(event.delta);
            if (relay.matching) {
              // Without a timeline the result cannot be checked: what the voice says now is cut.
              relay.stop();
              output = outputCut(output);
            }
          } else {
            const fragment = { text: event.delta, start: event.start_ms, end: event.end_ms };
            const checked = relay.text(fragment, nowMs);
            if (checked !== null) return yield* relayStep(checked, nowMs);
          }
          if (HOLD_VOICE_UNTIL_RESULT && outputDropping(output)) return;
          if (answer !== null && !answer.said) {
            answer.heard += event.delta;
            answer.said = startedSaying(answer.text, answer.heard);
          }
          if (!answer?.shown) yield* addTranscript("assistant", "voice", event.delta);
          return;
        }
        case "session.delegation.created": {
          lastActivity = nowMs;
          // A newer hand-off replaces any spoken request that has not acted yet.
          yield* cancelTurns((turn) => turn.via === "voice");
          if (HOLD_VOICE_UNTIL_RESULT) {
            // Held from this hand-off on, whatever was held, dropped or cut before.
            output = outputHold(outputOpen(output), nowMs);
            answerHeld = false;
            answer = null;
            relay.stop();
          }
          // An empty append with the delegation's id cancels the automatic "Okay, doing that".
          yield* sendLive({
            type: "session.thinking.append",
            event_id: nextId("hold"),
            delegation_id: event.delegation.id,
            content: "",
          });
          if (HOLD_VOICE_UNTIL_RESULT && MATCH_RESULT_SPEECH && timedTranscript && !toldHandOff) {
            toldHandOff = true;
            yield* sendLive({
              type: "session.instructions.append",
              event_id: nextId("wait"),
              delegation_id: null,
              content: HANDED_OFF_INSTRUCTION,
            });
          }
          const target = speechCard;
          speechCard = undefined;
          yield* startTurn({ kind: "voice" }, event.delegation.id, nowMs, target);
          return;
        }
        case "session.usage.updated": {
          if (linkUsage !== null) linkUsage.reportedSeconds = event.usage.seconds;
          yield* emitUsage(nowMs);
          return;
        }
        case "error": {
          yield* Effect.logWarning("CEO mode voice endpoint error", {
            code: event.error.code ?? null,
            message: event.error.message,
          });
          return;
        }
        default:
          return;
      }
    });

    const flushEarly = (nowMs: number) => {
      const ready = drainEarly(handleRef, nowMs);
      return ready.length === 0
        ? Effect.void
        : Queue.offerAll(
            inbox,
            ready.map((event): Input => ({ kind: "client", event })),
          ).pipe(Effect.asVoid);
    };

    const onTick = Effect.fn("CeoVoice.onTick")(function* (nowMs: number) {
      yield* flushEarly(nowMs);
      if (nowMs - lastSettingsRead >= SETTINGS_EVERY_MS) {
        lastSettingsRead = nowMs;
        const settings = yield* serverSettings.getSettings.pipe(Effect.option);
        if (Option.isSome(settings)) capUsd = settings.value.ceoVoice.dailyCapUsd;
      }
      if ((phase === "live" || phase === "connecting") && capReached(yield* spend(nowMs, capUsd))) {
        return yield* stopForCap(nowMs);
      }
      // A mic spike pauses an action for corrections. Only new words require a new decision.
      for (const turn of activeTurns) {
        if (
          turn.interrupted &&
          !turn.cancelled &&
          !turn.acting &&
          !speech.speaking &&
          nowMs - Math.max(lastSpeechEndAt, lastUserTranscriptAt) >= INTERRUPT_WAIT_MS
        ) {
          if (turn.transcriptVersion === transcriptVersion) {
            turn.interrupted = false;
            continue;
          }
          yield* cancelTurns((candidate) => candidate === turn);
          yield* startTurn({ kind: "voice" }, turn.delegationId, nowMs, turn.card);
        }
      }
      if (
        phase === "live" &&
        activeTurns.size === 0 &&
        !speech.speaking &&
        nowMs - Math.max(lastActivity, outputTalkingUntil(output)) >= IDLE_HANG_UP_MS
      ) {
        return yield* hangUp(nowMs, "asleep");
      }
      if (phase === "live" && relay.matching) yield* relayStep(relay.tick(), nowMs);
      const started = relay.matching ? relay.saying(nowMs) : answer?.said === true;
      if (HOLD_VOICE_UNTIL_RESULT && answer !== null && !started && !answer.read) {
        const waited = nowMs - answer.since;
        const talking = relay.matching
          ? relay.quietFor() < QUIET_GAP_MS
          : outputTalkingUntil(output) > nowMs;
        if (
          phase === "live" &&
          waited >= RESULT_READ_WAIT_MS &&
          (!talking || waited >= RESULT_READ_MAX_WAIT_MS)
        ) {
          yield* readAnswer(nowMs);
        }
      }
      if (HOLD_VOICE_UNTIL_RESULT && answer !== null) {
        const finished = relay.matching
          ? relay.said()
          : answerFinished(output, answer, nowMs, ANSWER_PAUSE_MS);
        if (finished) {
          // Said once: what the voice adds after it, such as its own readback, is dropped.
          yield* logRelay(true, "said");
          relay.stop();
          output = outputHold(output, nowMs);
          answerHeld = true;
          answer = null;
        } else if (!started && nowMs - answer.since >= ANSWER_WAIT_MS) {
          yield* logRelay(false, "gave up");
          answer = null;
          if (relay.matching) {
            // Never said word for word: what the voice says instead stays out until the user talks.
            relay.stop();
            output = outputHold(output, nowMs);
            answerHeld = true;
          }
        } else if (
          relay.matching &&
          !started &&
          answer.read &&
          answer.reads < 2 &&
          phase === "live" &&
          nowMs - answer.readAt >= RESULT_ASK_AGAIN_MS &&
          (relay.quietFor() >= RESULT_ASK_QUIET_MS || voiceGone(nowMs))
        ) {
          yield* readAnswer(nowMs);
        }
      }
      if (phase === "live" && muted) yield* feedSilence(nowMs);
      endCut(nowMs);
      yield* present(nowMs);
      if (phase === "live" && nowMs - lastUsageEmit >= USAGE_EVERY_MS) yield* emitUsage(nowMs);
    });

    const handle = Effect.fn("CeoVoice.handle")(
      function* (input: Input) {
        const nowMs = yield* Clock.currentTimeMillis;
        switch (input.kind) {
          case "client":
            return yield* onClient(input.event, nowMs);
          case "live":
            if (input.generation !== generation || link === null) return;
            return yield* onLive(input.event, nowMs);
          case "opened": {
            if (input.generation !== generation || phase !== "connecting" || closing) {
              return yield* input.link.close.pipe(Effect.forkIn(serviceScope));
            }
            link = input.link;
            linkUsage = input.usage;
            relay.reset();
            timedTranscript = true;
            toldHandOff = false;
            everOpened = true;
            openFailures = 0;
            phase = "live";
            note = null;
            lastActivity = nowMs;
            // Background for the new session before the user's first words reach it.
            if (resumeNote !== null) {
              yield* sendLive({
                type: "session.thinking.append",
                event_id: nextId("resume"),
                delegation_id: null,
                content: resumeNote,
              });
              resumeNote = null;
            }
            if (muted) {
              yield* sendLive({ type: "session.input_audio.mute", event_id: nextId("mute") });
              silenceSentAt = nowMs - MUTED_SILENCE_START_MS;
              yield* feedSilence(nowMs);
            } else {
              for (const chunk of buffered) {
                yield* sendLive({ type: "session.input_audio.append", audio: chunk.pcm });
              }
            }
            buffered = [];
            keepEverything = false;
            // One read for all of them: a second would replace the first before it was said.
            const waiting = waitingResults.splice(0);
            if (waiting.length) {
              const shown = waiting.some((result) => result.shown);
              if (shown)
                for (const result of waiting) if (!result.shown) yield* showResult(result.text);
              yield* say(
                waiting.map((result) => result.text).join(" "),
                null,
                nowMs,
                shown ? "already-shown" : false,
              );
            }
            yield* emitState;
            return yield* emitUsage(nowMs);
          }
          case "openFailed": {
            if (input.generation !== generation || closing) return;
            openFailures += 1;
            buffered = [];
            keepEverything = false;
            if (!everOpened || openFailures >= 2) {
              phase = "ended";
              return yield* Queue.fail(outbox, input.error);
            }
            phase = "asleep";
            note = `Voice could not reconnect: ${input.error.message} It tries again when you talk or tap.`;
            return yield* emitState;
          }
          case "ended": {
            if (input.generation !== generation) return;
            if (endAfterClose) {
              phase = "ended";
              yield* emitUsage(nowMs);
              return yield* Queue.end(outbox);
            }
            if (link !== null) {
              // The endpoint ended it, not a hang-up. A result it never said waits for the next
              // session; nothing else of this one carries over.
              link = null;
              linkUsage = null;
              speechCard = undefined;
              phase = "asleep";
              if (answer !== null && !answer.said)
                waitingResults.push({ text: answer.text, shown: answer.shown });
              answer = null;
              answerHeld = false;
              output = OUTPUT_IDLE;
              relay.reset();
              note =
                input.end.reason === "expired"
                  ? "The voice session reached its time limit; it reconnects when you talk or tap."
                  : "The voice connection dropped; it reconnects when you talk or tap.";
              yield* emitState;
            }
            return yield* emitUsage(nowMs);
          }
          case "line":
            return yield* onLine(input.line);
          case "ceoOff":
            phase = "ended";
            return yield* Queue.fail(outbox, input.error);
          case "turnEnded": {
            const { turn, result } = input;
            activeTurns.delete(turn);
            if (activeTurns.size === 0) yield* emitState;
            lastActivity = nowMs;
            // Replaced or decided again: the newer request speaks for it.
            if (turn.cancelled || result === "cancelled") return;
            if (result === "failed")
              return yield* say(SOMETHING_WENT_WRONG, turn.delegationId, nowMs, true);
            const acted = result.acted;
            if (acted?.act.action.kind === "refresh")
              return yield* say(result.say, turn.delegationId, nowMs, true);
            if (acted !== null) {
              const outcome = acted.result;
              const { card } = turn;
              yield* emit({
                type: "action",
                threadId: cardThread(card),
                ...(isCeoFactoryCard(card)
                  ? { askId: card.askId, title: `${factoryCardHeading(card)}: ${card.title}` }
                  : { title: card.title }),
                outcome: outcome.outcome,
                summary:
                  outcome.outcome === "pending"
                    ? outcome.summary
                    : outcome.outcome === "stale"
                      ? outcome.reason
                      : acted.act.readback,
                actionId: outcome.outcome === "pending" ? outcome.actionId : null,
                commitsAt: outcome.outcome === "pending" ? outcome.commitsAt : null,
              });
            }
            return yield* say(result.say, turn.delegationId, nowMs, acted === null);
          }
          case "tick":
            return yield* onTick(nowMs);
        }
      },
      (effect, input) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("CEO mode voice event failed", { kind: input.kind, cause }),
          ),
        ),
    );

    /** Ends the session once: stops its fibers and closes every link it opened; `watch` records them. */
    const shutdown = Effect.suspend(() => {
      if (shutDown) return Effect.void;
      shutDown = true;
      closing = true;
      if (sessions.get(init.id) === handleRef) sessions.delete(init.id);
      link = null;
      return Scope.close(scope, Exit.void).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.forEach([...openLinks], (open) => open.close, {
              concurrency: "unbounded",
              discard: true,
            }),
          ).pipe(Effect.forkIn(serviceScope)),
        ),
        Effect.asVoid,
      );
    });

    const handleRef: SessionHandle = {
      inbox,
      stop: Effect.suspend(() => {
        phase = "ended";
        return Queue.end(outbox).pipe(Effect.andThen(shutdown));
      }),
      expectedSeq: 0,
      early: new Map(),
    };
    sessions.set(init.id, handleRef);

    yield* Effect.forever(Queue.take(inbox).pipe(Effect.flatMap(handle))).pipe(
      Effect.forkIn(scope),
    );
    yield* Effect.forever(
      Effect.sleep(TICK).pipe(Effect.andThen(Queue.offer(inbox, { kind: "tick" }))),
    ).pipe(Effect.forkIn(scope));
    yield* ceoMode.subscribe.pipe(
      Stream.runForEach((item) =>
        item.kind === "line" ? Queue.offer(inbox, { kind: "line", line: item.line }) : Effect.void,
      ),
      Effect.catch((error) => Queue.offer(inbox, { kind: "ceoOff", error })),
      Effect.forkIn(scope),
    );
    yield* openLink(false);

    return { outbox, shutdown };
  });

  const connect: CeoVoice["Service"]["connect"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- The voice RPC error has no cause field and settings can contain secrets.
              new CeoVoiceError({ reason: "unavailable", detail: "Settings could not be read." }),
          ),
        );
        if (!settings.ceoModeEnabled) return yield* new CeoModeError({ reason: "disabled" });
        const url = liveSessionsUrl(settings.ceoVoice.endpointUrl);
        const apiKey = yield* readKey(settings.ceoVoice.apiKey);
        if (url === null || apiKey === "") {
          return yield* new CeoVoiceError({ reason: "not_configured" });
        }
        // A client reconnecting with the same id replaces its old session, which closes now.
        const previous = sessions.get(input.voiceSessionId);
        if (previous !== undefined) yield* previous.stop;
        const nowMs = yield* Clock.currentTimeMillis;
        const capUsd = settings.ceoVoice.dailyCapUsd;
        if (capReached(yield* spend(nowMs, capUsd))) {
          return yield* new CeoVoiceError({
            reason: "capped",
            detail: `Today's cap is $${capUsd}.`,
          });
        }
        const session = yield* Effect.acquireRelease(
          startSession({
            id: input.voiceSessionId,
            muted: input.mode === "read",
            source: input.source ?? "web",
            voice: settings.ceoVoice.voice,
            capUsd,
          }),
          (started) => started.shutdown,
        );
        return Stream.fromQueue(session.outbox);
      }),
    );

  const send: CeoVoice["Service"]["send"] = Effect.fn("CeoVoice.send")(function* (input) {
    const handle = sessions.get(input.voiceSessionId);
    if (handle === undefined) return yield* new CeoVoiceError({ reason: "unknown_session" });
    if (input.seq < handle.expectedSeq || handle.early.has(input.seq)) return;
    const nowMs = yield* Clock.currentTimeMillis;
    // A session far behind catches up by dropping mic audio, never taps, text or mutes.
    const events =
      Queue.sizeUnsafe(handle.inbox) > MAX_INBOX
        ? input.events.filter((event) => event.type !== "audio")
        : input.events;
    handle.early.set(input.seq, { events, at: nowMs });
    // Every batch now in order goes in at once, so a concurrent send cannot slip in between.
    const ready = drainEarly(handle, nowMs);
    if (ready.length > 0) {
      yield* Queue.offerAll(
        handle.inbox,
        ready.map((event): Input => ({ kind: "client", event })),
      );
    }
  });

  return CeoVoice.of({ connect, send });
});

export const layer = Layer.effect(CeoVoice, make);
