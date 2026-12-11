import {
  CEO_VOICE_SAMPLE_RATE,
  type CeoCard,
  type CeoCardAction,
  type CeoLine,
  CeoModeError,
  type CeoVoiceClientEvent,
  type CeoVoiceConnectInput,
  CeoVoiceError,
  type CeoVoiceSendInput,
  type CeoVoiceServerEvent,
  isSecretReference,
  type SettingsSecretValue,
  type ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
import {
  backendUserContent,
  type ThreadMessageText,
  threadMessagesText,
  type VoiceRequest,
  type VoiceTurnText,
} from "./voiceBackendPrompt.ts";
import { capReached, openSessionSeconds, roundUsd, voiceCostUsd } from "./voiceCost.ts";
import {
  CEO_VOICE_INSTRUCTIONS,
  cardReadContent,
  EMPTY_TALLY,
  followLine,
  lineEmptyText,
  resultReadContent,
  resumeMessage,
  spokenCard,
  startedSaying,
  type VoiceActionTally,
} from "./voicePrompts.ts";
import {
  CEO_VOICE_MODEL,
  decodeClientPcm,
  decodeOutputPcm,
  type LiveServerEvent,
  liveSessionsUrl,
  nextOutputState,
  nextSpeechState,
  OUTPUT_IDLE,
  outputBargeIn,
  outputDropping,
  outputHold,
  outputPlayback,
  outputRelease,
  outputTalkingUntil,
  pcmDurationMs,
  pcmLevel,
  QUIET,
} from "./voiceProtocol.ts";
import { runVoiceTurn, type VoiceTurnResult } from "./voiceTurn.ts";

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
const ACK_DELAY_MS = 800;
/**
 * The hand-off can come before the user's last words are transcribed, mostly after a barge-in.
 * Claude waits until the transcript has been still this long, but never longer than the cap.
 */
const TRANSCRIPT_SETTLE_MS = 300;
const TRANSCRIPT_SETTLE_MAX_MS = 800;
/**
 * D17: the voice's own words between a hand-off and Claude's result never reach the user (it
 * said "Merged." inside the undo window), and the result is read word for word when the voice has
 * not started saying it `RESULT_READ_WAIT_MS` after it went in. False relays the voice as it talks.
 */
const HOLD_VOICE_UNTIL_RESULT = true;
const RESULT_READ_WAIT_MS = 1_000;
/** While the voice talks without saying the result, how long to wait before reading it anyway. */
const RESULT_READ_MAX_WAIT_MS = 3_000;

type Phase = "connecting" | "live" | "asleep" | "capped" | "ended";

type Input =
  | { readonly kind: "client"; readonly event: CeoVoiceClientEvent }
  | { readonly kind: "live"; readonly generation: number; readonly event: LiveServerEvent }
  | { readonly kind: "opened"; readonly generation: number; readonly link: LiveLink }
  | { readonly kind: "openFailed"; readonly generation: number; readonly error: CeoVoiceError }
  | { readonly kind: "ended"; readonly generation: number; readonly end: LiveEnd }
  | { readonly kind: "line"; readonly line: CeoLine }
  | { readonly kind: "ceoOff"; readonly error: CeoModeError }
  | {
      readonly kind: "turnDone";
      readonly delegationId: string | null;
      readonly card: CeoCard;
      readonly result: VoiceTurnResult;
    }
  | { readonly kind: "tick" };

interface SessionHandle {
  readonly inbox: Queue.Queue<Input>;
  /** Seconds its open live session has used; 0 when none is open. */
  readonly openSeconds: (nowMs: number) => number;
  readonly stop: Effect.Effect<void>;
  expectedSeq: number;
  readonly early: Map<number, ReadonlyArray<CeoVoiceClientEvent>>;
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

function countAction(tally: VoiceActionTally, kind: CeoCardAction["kind"]): VoiceActionTally {
  switch (kind) {
    case "settle":
      return { ...tally, settled: tally.settled + 1 };
    case "snooze":
      return { ...tally, snoozed: tally.snoozed + 1 };
    case "skip":
      return { ...tally, skipped: tally.skipped + 1 };
    case "open":
      return tally;
    default:
      return { ...tally, sent: tally.sent + 1 };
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

  const localNow = DateTime.nowInCurrentZone.pipe(DateTime.withCurrentZoneLocal);
  const today = localNow.pipe(Effect.map(DateTime.formatIsoDate));
  const nowText = localNow.pipe(
    Effect.map(
      (zoned) =>
        `${DateTime.format(zoned, { dateStyle: "full", timeStyle: "short", locale: "en-US" })} (${DateTime.formatIsoOffset(zoned)})`,
    ),
  );
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

  const openSecondsOfOthers = (self: string, nowMs: number) => {
    let total = 0;
    for (const [id, handle] of sessions) if (id !== self) total += handle.openSeconds(nowMs);
    return total;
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

  const readMore = (card: CeoCard, what: string) =>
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
        return [
          `Looking for: ${what}`,
          looseEnds,
          unverified,
          `Messages:\n${threadMessagesText(messages, READ_MORE_LENGTH)}`,
        ]
          .filter((part) => part !== "")
          .join("\n\n");
      }),
    );

  const startSession = Effect.fn("CeoVoice.startSession")(function* (init: {
    readonly id: string;
    readonly muted: boolean;
    readonly source: "web" | "mobile";
    readonly url: string;
    readonly voice: string;
    readonly capUsd: number;
    readonly day: string;
    readonly todayClosed: number;
  }) {
    const inbox = yield* Queue.unbounded<Input>();
    const outbox = yield* Queue.unbounded<
      CeoVoiceServerEvent,
      CeoModeError | CeoVoiceError | Cause.Done
    >();
    const scope = yield* Scope.make();
    const turnLock = yield* Semaphore.make(1);
    const startedAt = yield* Clock.currentTimeMillis;

    let phase: Phase = "connecting";
    let closing = false;
    let muted = init.muted;
    let note: string | null = null;
    let generation = 0;
    let everOpened = false;
    let openFailures = 0;
    let link: LiveLink | null = null;
    /** Every link opened and not yet ended, so a shutdown can close one that is still opening. */
    const openLinks = new Set<LiveLink>();
    let linkStartedAt = 0;
    let linkReported = 0;
    let sessionClosedSeconds = 0;
    let day = init.day;
    let todayClosed = init.todayClosed;
    let capUsd = init.capUsd;
    let voice = init.voice;
    let url = init.url;
    let endAfterClose = false;
    let eventCount = 0;
    let actionCount = 0;
    let speech = QUIET;
    let buffered: Array<{ readonly pcm: string; readonly ms: number }> = [];
    let keepEverything = false;
    let output = OUTPUT_IDLE;
    let holdUntil = 0;
    /** Claude's result, until the voice is heard saying it or it is read word for word. */
    let resultRead: {
      readonly text: string;
      readonly since: number;
      readonly heard: string;
    } | null = null;
    /** A result sent word for word and not heard yet; it goes first in the next card read. */
    let unsaid: { readonly text: string; readonly heard: string } | null = null;
    let lastActivity = startedAt;
    let lastUserTranscriptAt = 0;
    let lastUsageEmit = 0;
    let lastSettingsRead = startedAt;
    let turnsInFlight = 0;
    const waitingCommentary: Array<string> = [];
    const turns: Array<{
      speaker: VoiceTurnText["speaker"];
      via: VoiceTurnText["via"];
      text: string;
    }> = [];
    let turnNumber = -1;
    let lastTurnKey = "";
    let line: CeoLine | null = null;
    let presented: { readonly card: CeoCard; readonly spoken: string } | null = null;
    let pendingRead: { readonly card: CeoCard; readonly kind: "new" | "update" } | null = null;
    let lineEmptyPending = false;
    const history: Array<string> = [];
    let tally: VoiceActionTally = EMPTY_TALLY;
    const messages = new Map<string, ReadonlyArray<ThreadMessageText>>();

    const nextId = (prefix: string) => `${prefix}_${++eventCount}`;
    const emit = (event: CeoVoiceServerEvent) => Queue.offer(outbox, event).pipe(Effect.asVoid);
    const emitState = Effect.suspend(() =>
      phase === "ended" ? Effect.void : emit({ type: "state", state: phase, muted, note }),
    );
    const openSeconds = (nowMs: number) =>
      link === null
        ? 0
        : openSessionSeconds({ startedAtMs: linkStartedAt, nowMs, reportedSeconds: linkReported });
    const emitUsage = (nowMs: number) => {
      lastUsageEmit = nowMs;
      const todaySeconds = todayClosed + openSeconds(nowMs) + openSecondsOfOthers(init.id, nowMs);
      return emit({
        type: "usage",
        sessionSeconds: round1(sessionClosedSeconds + openSeconds(nowMs)),
        todaySeconds: round1(todaySeconds),
        todayUsd: roundUsd(voiceCostUsd(todaySeconds)),
        capUsd,
      });
    };
    const sendLive = (event: Readonly<Record<string, unknown>>) =>
      link === null ? Effect.void : link.send(event);

    const addTranscript = (speaker: "user" | "assistant", via: "voice" | "typed", text: string) => {
      const key = `${speaker}:${via}`;
      const last = turns.at(-1);
      if (key !== lastTurnKey || last === undefined) {
        turnNumber += 1;
        lastTurnKey = key;
        turns.push({ speaker, via, text });
        if (turns.length > TRANSCRIPT_TURNS) turns.shift();
      } else {
        last.text += text;
      }
      return emit({ type: "transcript", turn: turnNumber, speaker, via, text });
    };

    /** Says a backend result; held until the voice is live again when it is not. */
    const say = (content: string, delegationId: string | null, nowMs: number) => {
      if (link === null) {
        waitingCommentary.push(content);
        return Effect.void;
      }
      holdUntil = Math.max(holdUntil, nowMs + SPEECH_START_HOLD_MS);
      if (HOLD_VOICE_UNTIL_RESULT) {
        output = outputRelease(output, nowMs);
        resultRead = { text: content, since: nowMs, heard: "" };
      }
      return sendLive({
        type: "session.commentary.append",
        event_id: nextId("commentary"),
        delegation_id: delegationId,
        content,
      });
    };

    const bargeIn = (nowMs: number) => {
      output = outputBargeIn(output, nowMs);
      resultRead = null;
      unsaid = null;
      return emit({ type: "audio.drop" });
    };

    const quiet = (nowMs: number) =>
      turnsInFlight === 0 &&
      resultRead === null &&
      !speech.speaking &&
      nowMs >= holdUntil &&
      nowMs >= outputTalkingUntil(output) + QUIET_GAP_MS;

    /** Records a closed link's billed seconds; runs once per link, whatever ended it. */
    const watch = Effect.fn("CeoVoice.watch")(function* (opened: LiveLink, gen: number) {
      const openedAt = yield* Clock.currentTimeMillis;
      yield* Effect.gen(function* () {
        const end = yield* opened.ended;
        openLinks.delete(opened);
        const endedAt = yield* Clock.currentTimeMillis;
        const seconds = end.seconds ?? Math.max(0, endedAt - openedAt) / 1_000;
        const closedDay = yield* today;
        yield* store.addSession(closedDay, seconds, iso(endedAt));
        sessionClosedSeconds += seconds;
        todayClosed = (yield* store.day(day)).seconds;
        yield* Effect.logInfo("CEO mode voice session closed", {
          liveSessionId: opened.sessionId,
          seconds,
          reason: end.reason,
        });
        yield* Queue.offer(inbox, { kind: "ended", generation: gen, end });
      }).pipe(Effect.forkIn(serviceScope));
    });

    const resumeItems = (cardIsNew: boolean) => {
      const lastUser = turns.findLast((turn) => turn.speaker === "user")?.text.trim();
      const lastAssistant = turns.findLast((turn) => turn.speaker === "assistant")?.text.trim();
      return [
        {
          type: "message",
          role: "developer",
          content: [
            {
              type: "input_text",
              text: resumeMessage({
                history: history.slice(-HISTORY_LINES),
                card: presented?.spoken ?? null,
                cardIsNew,
              }),
            },
          ],
        },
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

    const openLink = Effect.fn("CeoVoice.openLink")(function* (resume: boolean) {
      generation += 1;
      const gen = generation;
      phase = "connecting";
      yield* emitState;
      const settings = yield* serverSettings.getSettings.pipe(Effect.option);
      if (Option.isSome(settings)) {
        voice = settings.value.ceoVoice.voice;
        url = liveSessionsUrl(settings.value.ceoVoice.endpointUrl) ?? url;
      }
      const apiKey = Option.isSome(settings) ? yield* readKey(settings.value.ceoVoice.apiKey) : "";
      const input = resume ? resumeItems(pendingRead?.kind === "new") : [];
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
      yield* Effect.uninterruptibleMask((restore) =>
        (apiKey === ""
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
            Effect.sync(() => openLinks.add(opened)).pipe(Effect.andThen(watch(opened, gen))),
          ),
          Effect.matchEffect({
            onFailure: (error) =>
              Queue.offer(inbox, { kind: "openFailed", generation: gen, error }),
            onSuccess: (opened) =>
              Queue.offer(inbox, { kind: "opened", generation: gen, link: opened }),
          }),
        ),
      ).pipe(Effect.forkIn(scope));
    });

    const reconnect = Effect.fn("CeoVoice.reconnect")(function* (why: string) {
      if (phase !== "asleep" || closing) return;
      yield* Effect.logDebug("CEO mode voice reconnecting", { why });
      yield* openLink(true);
    });

    const hangUp = Effect.fn("CeoVoice.hangUp")(function* (
      nowMs: number,
      nextPhase: "asleep" | "capped",
    ) {
      phase = nextPhase;
      speech = QUIET;
      buffered = [];
      keepEverything = false;
      output = OUTPUT_IDLE;
      resultRead = null;
      unsaid = null;
      yield* emitState;
      // Before the link is dropped: its seconds count only once the close records them.
      yield* emitUsage(nowMs);
      const closingLink = link;
      link = null;
      if (closingLink !== null) yield* closingLink.close.pipe(Effect.forkIn(scope));
    });

    const stopForCap = Effect.fn("CeoVoice.stopForCap")(function* (nowMs: number) {
      note = `Voice stopped for today: it reached the $${capUsd} daily cap. Text mode until tomorrow.`;
      const hadLink = link !== null;
      endAfterClose = true;
      yield* hangUp(nowMs, "capped");
      if (!hadLink) {
        phase = "ended";
        yield* Queue.end(outbox);
      }
    });

    const messagesFor = (card: CeoCard) => {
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

    const startTurn = Effect.fn("CeoVoice.startTurn")(function* (
      request: VoiceRequest,
      delegationId: string | null,
    ) {
      const card = presented?.card;
      if (card === undefined) {
        const nowMs = yield* Clock.currentTimeMillis;
        return yield* say("There is no card right now; nothing changed.", delegationId, nowMs);
      }
      turnsInFlight += 1;
      const via = request.kind === "typed" ? "typed" : "voice";
      yield* turnLock
        .withPermits(1)(
          Effect.gen(function* () {
            if (request.kind === "voice") {
              const handedOffAt = yield* Clock.currentTimeMillis;
              for (;;) {
                const at = yield* Clock.currentTimeMillis;
                if (at - lastUserTranscriptAt >= TRANSCRIPT_SETTLE_MS) break;
                if (at - handedOffAt >= TRANSCRIPT_SETTLE_MAX_MS) break;
                yield* Effect.sleep("50 millis");
              }
            }
            const nowMs = yield* Clock.currentTimeMillis;
            const userContent = backendUserContent({
              now: yield* nowText,
              history: history.slice(-HISTORY_LINES),
              card,
              messages: yield* messagesFor(card),
              turns: [...turns],
              request,
            });
            const result = yield* runVoiceTurn(
              {
                ask: claude.ask,
                readMore: (what) => readMore(card, what),
                act: (act) =>
                  ceoMode.act({
                    threadId: card.threadId,
                    briefKey: card.briefKey,
                    action: act.action,
                    via,
                    source: init.source,
                    clientActionId: `${init.id.slice(0, 48)}:${++actionCount}`,
                  }),
              },
              { card, userContent, nowMs },
            );
            const acted = result.acted;
            // Recorded before the next turn starts, so it never repeats this one.
            if (acted !== null && acted.result.outcome !== "stale") {
              const summary =
                acted.result.outcome === "pending" ? acted.result.summary : acted.act.readback;
              history.push(`On "${card.title}": ${summary}`);
              tally = countAction(tally, acted.act.action.kind);
            }
            yield* Effect.logInfo("CEO mode voice turn", {
              via,
              claudeMs: result.calls.map((call) => call.ms),
              route: result.calls.map((call) => call.route),
              acted: acted?.act.action.kind ?? null,
              outcome: acted?.result.outcome ?? null,
              failure: result.failure,
            });
            yield* Queue.offer(inbox, { kind: "turnDone", delegationId, card, result });
          }),
        )
        .pipe(Effect.forkIn(scope));
    });

    const present = Effect.fn("CeoVoice.present")(function* (nowMs: number) {
      if (phase !== "live" || link === null || !quiet(nowMs)) return;
      if (pendingRead !== null) {
        const { card, kind } = pendingRead;
        pendingRead = null;
        lineEmptyPending = false;
        const spoken = spokenCard(card);
        presented = { card, spoken };
        holdUntil = nowMs + SPEECH_START_HOLD_MS;
        lastActivity = nowMs;
        // Quiet context asking for a word-for-word read, never an instruction; see CEO_VOICE_INSTRUCTIONS.
        yield* sendLive({
          type: "session.thinking.append",
          event_id: nextId("card"),
          delegation_id: null,
          content: cardReadContent(spoken, kind, unsaid?.text ?? null),
        });
        unsaid = null;
        yield* emit({ type: "card", threadId: card.threadId, briefKey: card.briefKey });
        yield* messagesFor(card).pipe(Effect.forkIn(scope));
        return;
      }
      if (lineEmptyPending) {
        lineEmptyPending = false;
        const empty = lineEmptyText(tally, line?.working ?? 0);
        const before = unsaid?.text;
        unsaid = null;
        yield* say(before === undefined ? empty : `${before} ${empty}`, null, nowMs);
      }
    });

    const onLine = Effect.fn("CeoVoice.onLine")(function* (next: CeoLine) {
      const first = line === null;
      line = next;
      const showing = presented;
      const step = followLine(showing?.card ?? null, next.cards);
      if (step.kind === "same") {
        if (showing !== null) presented = { card: step.card, spoken: showing.spoken };
        pendingRead = null;
        return;
      }
      if (step.kind === "update") {
        pendingRead = { card: step.card, kind: "update" };
        return;
      }
      if (showing !== null) {
        presented = null;
        yield* emit({ type: "card", threadId: null, briefKey: null });
      }
      if (step.kind === "empty") {
        pendingRead = null;
        // Said once: when the last card leaves, or when voice starts with nothing to do.
        lineEmptyPending = showing !== null || first;
        return;
      }
      pendingRead = { card: step.card, kind: "new" };
      // A card that shows up while asleep is read at once (the line was empty or moved on).
      yield* reconnect("card");
    });

    const onClient = Effect.fn("CeoVoice.onClient")(function* (
      event: CeoVoiceClientEvent,
      nowMs: number,
    ) {
      switch (event.type) {
        case "audio": {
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
          if (muted || phase === "capped" || phase === "ended") return;
          if (HOLD_VOICE_UNTIL_RESULT && step.started) {
            resultRead = null;
            unsaid = null;
          }
          if (step.ended) holdUntil = Math.max(holdUntil, nowMs + REPLY_WINDOW_MS);
          if (phase === "live" && link !== null) {
            if (step.started && outputTalkingUntil(output) > nowMs) yield* bargeIn(nowMs);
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
          lastActivity = nowMs;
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
          yield* startTurn({ kind: "typed", text: event.text }, null);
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
          const step = nextOutputState(
            output,
            { durationMs: pcmDurationMs(bytes.length), level: pcmLevel(bytes) },
            nowMs,
            speech.speaking,
          );
          output = step.state;
          if (step.relay) yield* emit({ type: "audio", pcm: event.delta });
          return;
        }
        case "session.input_transcript.delta": {
          lastActivity = nowMs;
          lastUserTranscriptAt = nowMs;
          yield* addTranscript("user", "voice", event.delta);
          return;
        }
        case "session.output_transcript.delta": {
          if (HOLD_VOICE_UNTIL_RESULT && outputDropping(output)) return;
          if (resultRead !== null) {
            const heard = resultRead.heard + event.delta;
            resultRead = startedSaying(resultRead.text, heard) ? null : { ...resultRead, heard };
          }
          if (unsaid !== null) {
            const heard = unsaid.heard + event.delta;
            unsaid = startedSaying(unsaid.text, heard) ? null : { ...unsaid, heard };
          }
          yield* addTranscript("assistant", "voice", event.delta);
          return;
        }
        case "session.delegation.created": {
          lastActivity = nowMs;
          if (HOLD_VOICE_UNTIL_RESULT) {
            output = outputHold(output, nowMs);
            resultRead = null;
            unsaid = null;
          }
          // An empty append with the delegation's id cancels the automatic "Okay, doing that".
          yield* sendLive({
            type: "session.thinking.append",
            event_id: nextId("hold"),
            delegation_id: event.delegation.id,
            content: "",
          });
          yield* startTurn({ kind: "voice" }, event.delegation.id);
          return;
        }
        case "session.usage.updated": {
          linkReported = event.usage.seconds;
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

    /** Sends Claude's result the way cards go in: quiet context asking for a word-for-word read. */
    const readResult = Effect.fn("CeoVoice.readResult")(function* (nowMs: number) {
      if (resultRead === null) return;
      const { text, since } = resultRead;
      resultRead = null;
      unsaid = { text, heard: "" };
      holdUntil = Math.max(holdUntil, nowMs + SPEECH_START_HOLD_MS);
      yield* Effect.logInfo("CEO mode voice read the result word for word", {
        waitedMs: nowMs - since,
      });
      yield* sendLive({
        type: "session.thinking.append",
        event_id: nextId("result"),
        delegation_id: null,
        content: resultReadContent(text),
      });
    });

    const onTick = Effect.fn("CeoVoice.onTick")(function* (nowMs: number) {
      if (nowMs - lastSettingsRead >= SETTINGS_EVERY_MS) {
        lastSettingsRead = nowMs;
        const settings = yield* serverSettings.getSettings.pipe(Effect.option);
        if (Option.isSome(settings)) capUsd = settings.value.ceoVoice.dailyCapUsd;
        const currentDay = yield* today;
        if (currentDay !== day) {
          day = currentDay;
          todayClosed = (yield* store.day(day)).seconds;
        }
      }
      if (phase === "live" || phase === "connecting") {
        const spend = {
          closedSeconds: todayClosed,
          openSeconds: openSeconds(nowMs) + openSecondsOfOthers(init.id, nowMs),
          capUsd,
        };
        if (capReached(spend)) return yield* stopForCap(nowMs);
      }
      if (
        phase === "live" &&
        turnsInFlight === 0 &&
        !speech.speaking &&
        nowMs - Math.max(lastActivity, outputTalkingUntil(output)) >= IDLE_HANG_UP_MS
      ) {
        return yield* hangUp(nowMs, "asleep");
      }
      if (resultRead !== null && phase === "live") {
        const waited = nowMs - resultRead.since;
        const talking = outputTalkingUntil(output) > nowMs;
        if (waited >= RESULT_READ_WAIT_MS && (!talking || waited >= RESULT_READ_MAX_WAIT_MS)) {
          yield* readResult(nowMs);
        }
      }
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
            linkStartedAt = nowMs;
            linkReported = 0;
            everOpened = true;
            openFailures = 0;
            phase = "live";
            note = null;
            lastActivity = nowMs;
            if (muted) {
              yield* sendLive({ type: "session.input_audio.mute", event_id: nextId("mute") });
            } else {
              for (const chunk of buffered) {
                yield* sendLive({ type: "session.input_audio.append", audio: chunk.pcm });
              }
            }
            buffered = [];
            keepEverything = false;
            for (const content of waitingCommentary.splice(0)) yield* say(content, null, nowMs);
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
              // The endpoint ended it, not a hang-up.
              link = null;
              phase = "asleep";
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
          case "turnDone": {
            turnsInFlight -= 1;
            lastActivity = nowMs;
            const acted = input.result.acted;
            if (acted !== null) {
              const outcome = acted.result;
              yield* emit({
                type: "action",
                threadId: input.card.threadId,
                title: input.card.title,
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
            return yield* say(input.result.say, input.delegationId, nowMs);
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

    const handleRef: SessionHandle = {
      inbox,
      openSeconds,
      stop: Effect.suspend(() => {
        phase = "ended";
        return Queue.end(outbox).pipe(Effect.asVoid);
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

    /** Ends the session: stops its fibers and closes every link it opened; usage is recorded by `watch`. */
    const shutdown = Effect.gen(function* () {
      closing = true;
      if (sessions.get(init.id) === handleRef) sessions.delete(init.id);
      yield* Scope.close(scope, Exit.void);
      link = null;
      yield* Effect.forEach([...openLinks], (open) => open.close, {
        concurrency: "unbounded",
        discard: true,
      });
    });

    return { outbox, shutdown };
  });

  const connect: CeoVoice["Service"]["connect"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            () =>
              new CeoVoiceError({ reason: "unavailable", detail: "Settings could not be read." }),
          ),
        );
        if (!settings.ceoModeEnabled) return yield* new CeoModeError({ reason: "disabled" });
        const url = liveSessionsUrl(settings.ceoVoice.endpointUrl);
        const apiKey = yield* readKey(settings.ceoVoice.apiKey);
        if (url === null || apiKey === "") {
          return yield* new CeoVoiceError({ reason: "not_configured" });
        }
        const day = yield* today;
        const todayClosed = (yield* store.day(day)).seconds;
        const nowMs = yield* Clock.currentTimeMillis;
        const capUsd = settings.ceoVoice.dailyCapUsd;
        if (
          capReached({
            closedSeconds: todayClosed,
            openSeconds: openSecondsOfOthers(input.voiceSessionId, nowMs),
            capUsd,
          })
        ) {
          return yield* new CeoVoiceError({
            reason: "capped",
            detail: `Today's cap is $${capUsd}.`,
          });
        }
        // A client reconnecting with the same id replaces its old session.
        const previous = sessions.get(input.voiceSessionId);
        if (previous !== undefined) yield* previous.stop;
        const session = yield* Effect.acquireRelease(
          startSession({
            id: input.voiceSessionId,
            muted: input.mode === "read",
            source: input.source ?? "web",
            url,
            voice: settings.ceoVoice.voice,
            capUsd,
            day,
            todayClosed,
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
    handle.early.set(input.seq, input.events);
    // A batch that never came holds up the rest only so long; audio after it matters more.
    if (handle.early.size > MAX_EARLY_BATCHES)
      handle.expectedSeq = Math.min(...handle.early.keys());
    for (;;) {
      const events = handle.early.get(handle.expectedSeq);
      if (events === undefined) return;
      handle.early.delete(handle.expectedSeq);
      handle.expectedSeq += 1;
      yield* Queue.offerAll(
        handle.inbox,
        events.map((event): Input => ({ kind: "client", event })),
      );
    }
  });

  return CeoVoice.of({ connect, send });
});

export const layer = Layer.effect(CeoVoice, make);
