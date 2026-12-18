import {
  type CeoActInput,
  type CeoActResult,
  type CeoBrief,
  CeoBriefContent,
  type CeoBriefState,
  type CeoCard,
  type CeoFactoryActInput,
  type CeoFactoryCard,
  type CeoFleetStats,
  type CeoLine,
  CeoModeError,
  type CeoNote,
  type CeoPendingQuestion,
  type CeoPlanBurn,
  type CeoStreamItem,
  type CeoUndoInput,
  type CeoUndoResult,
  type FactoryAsk,
  type FactoryAskId,
  type FactoryEvent,
  type FactoryProject,
  type FactoryProjectId,
  type FactorySnapshot,
  type FactoryTask,
  type FactoryTaskId,
  isFactoryThreadId,
  type OrchestrationV2ThreadShell,
  type RunId,
  type RuntimeRequestId,
  type ServerSettings as Settings,
  type SnoozePresetSetting,
  type ThreadId,
} from "@t3tools/contracts";
import { defaultCeoBriefModelSelection } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { Factory } from "../factory/Factory.ts";
import * as NextStepOffers from "../persistence/NextStepOffers.ts";
import { requestAlertText } from "../push/alertText.ts";
import { snoozeUntilTomorrow, type QuickReplyThreadView } from "../push/quickReplies.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BriefWriter from "./BriefWriter.ts";
import { type CeoActionPlan, type CeoStep, ceoStepCommand, planCeoAction } from "./ceoActions.ts";
import {
  currentStreak,
  extendStreak,
  NO_STREAK,
  planBurns,
  TOKEN_WINDOW_MINUTES,
  tokensPerMinute,
  type TurnTokenSample,
} from "./ceoFleet.ts";
import {
  buildLine,
  ceoBriefKey,
  isRecentSettleNotByUser,
  isUserThread,
  isWorkingShell,
  type LineCard,
  recommendsLeavingSettled,
  type ReplySignal,
  replySignal,
  resolvedDecision,
  settledTooEarlySignal,
} from "./ceoLine.ts";
import * as CeoStore from "./CeoStore.ts";
import * as CeoThreadSource from "./CeoThreadSource.ts";
import { factoryCardOf, placeFactoryCards } from "./factoryCards.ts";

/** How long an action waits before it commits, so it can be undone. */
const COMMIT_WINDOW = "5 seconds";
const COMMIT_WINDOW_MS = 5_000;
const TICK = "30 seconds";
/** Every this many ticks, reread every shell to catch changes no event announced. */
const RESYNC_TICKS = 10;
/** A tick never counts more working time than this, so a sleeping laptop adds none. */
const MAX_TICK_MS = 60_000;
const NOTE_TTL_MS = 10 * 60_000;
const MAX_NOTES = 20;
const REMEMBERED_ACTIONS = 200;
/**
 * How long a thread is taken to be acting on a card action: it starting to run then gets no note,
 * and its card stays off the line until the thread shows the change.
 */
const ACTED_GRACE_MS = 2 * 60_000;
/** Snooze without a time wakes the thread at 8 AM tomorrow on this machine. */
const SNOOZE_TOMORROW: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "at", day: "tomorrow", time: "08:00" },
];
const CHANGE_BATCH = "250 millis";
/** Briefs written at once. A strong model takes minutes per card, and the rest wait their turn. */
const BRIEF_WRITES_AT_ONCE = 3;
/**
 * How long a fallback or failed brief waits before each new try of its writer, counted from the end
 * of the try before. After the last, it stays until its thread or the brief writer changes.
 */
const RETRY_WAITS_MS = [10, 30, 90].map((minutes) => minutes * 60_000);

// A writer hands back decoded content (`after`, defaults filled), so the decoded side is what gets checked.
const validateContent = Schema.decodeUnknownEffect(Schema.toType(CeoBriefContent));

/** Threads CEO mode keeps: the user's own, open, settled by an agent lately, or working. */
function tracked(shell: OrchestrationV2ThreadShell, nowMs: number): boolean {
  return (
    isUserThread(shell) &&
    (shell.settledOverride !== "settled" ||
      shell.pendingRuntimeRequest !== null ||
      isWorkingShell(shell) ||
      isRecentSettleNotByUser(shell, nowMs))
  );
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** What a card's command changes in the thread: its run, question, plan, settle or snooze. */
const sentKey = (shell: OrchestrationV2ThreadShell) =>
  `${ceoBriefKey(shell)}|${shell.snoozedUntil == null ? "-" : DateTime.toEpochMillis(shell.snoozedUntil)}`;

/** A snooze time closer than this is due already; the orchestrator takes only future ones. */
const SNOOZE_LEAD_MS = 60_000;

const isAhead = (until: string, nowMs: number): boolean =>
  Option.match(DateTime.make(until), {
    onNone: () => false,
    onSome: (wake) => DateTime.toEpochMillis(wake) > nowMs + SNOOZE_LEAD_MS,
  });

/** Equal apart from the time it was built, so an unchanged line or fleet is not sent again. */
function sameExceptTime<A extends { readonly asOf: string }>(left: A, right: A): boolean {
  return JSON.stringify({ ...left, asOf: "" }) === JSON.stringify({ ...right, asOf: "" });
}

type CommitPlan = Extract<CeoActionPlan, { readonly kind: "commit" }>;

// The same plan is displayed before and after commit. Reserve “Sent” for delivery.
const pendingSummary = (plan: CommitPlan) =>
  plan.summary
    .replace(/^Sent: /, "Sending: ")
    .replace(/^Answered: /, "Answering: ")
    .replace(/^Settled$/, "Settling")
    .replace(/^Snoozed\b/, "Snoozing");

interface PendingAction {
  readonly actionId: string;
  readonly card: CeoCard;
  readonly brief: CeoBrief | null;
  readonly plan: CommitPlan;
  readonly commitsAtMs: number;
  readonly source: "web" | "mobile";
  committing: boolean;
}

/** A factory card's answer inside its undo window; it reaches the factory when it commits. */
interface FactoryPendingAction {
  readonly actionId: string;
  readonly card: CeoFactoryCard;
  readonly answer: { readonly optionKey?: string; readonly text?: string };
  readonly summary: string;
  readonly commitsAtMs: number;
  committing: boolean;
}

/** What CTO mode keeps of the factory: every project and task it may show, and the open asks. */
interface FactoryMirror {
  readonly projects: Map<FactoryProjectId, FactoryProject>;
  readonly tasks: Map<FactoryTaskId, FactoryTask>;
  readonly asks: Map<FactoryAskId, FactoryAsk>;
}

const isOpenUserAsk = (ask: FactoryAsk) => ask.status === "open" && ask.addressedTo === "user";

function mirrorEvent(mirror: FactoryMirror, event: FactoryEvent): boolean {
  switch (event.kind) {
    case "project":
      mirror.projects.set(event.project.id, event.project);
      return true;
    case "task":
      mirror.tasks.set(event.task.id, event.task);
      return true;
    case "ask":
      if (isOpenUserAsk(event.ask)) mirror.asks.set(event.ask.id, event.ask);
      else if (!mirror.asks.delete(event.ask.id)) return false;
      return true;
    default:
      return false;
  }
}

function mirrorSnapshot(mirror: FactoryMirror, snapshot: FactorySnapshot | null): void {
  mirror.projects.clear();
  mirror.tasks.clear();
  mirror.asks.clear();
  if (snapshot === null) return;
  for (const project of snapshot.projects) mirror.projects.set(project.id, project);
  for (const task of snapshot.tasks) mirror.tasks.set(task.id, task);
  for (const ask of snapshot.asks) if (isOpenUserAsk(ask)) mirror.asks.set(ask.id, ask);
}

/** The project, then the task when the card is about one: the card's first line. */
const factoryCardTitle = (card: CeoFactoryCard) =>
  card.taskTitle === null ? card.projectTitle : `${card.projectTitle} · ${card.taskTitle}`;

/** Who a factory card's notes are about. */
const factoryNoteAbout = (card: CeoFactoryCard) => ({
  threadId: card.leadThreadId,
  askId: card.askId,
  title: factoryCardTitle(card),
});

interface BriefSlot {
  /** Keep the user’s question when retrying a failed check. */
  readonly recheck?: { readonly id: string; readonly question: string };
  readonly briefKey: string;
  readonly state: CeoBriefState;
  /** Set while the writer tries again for a fallback or failed brief, which stays on the card. */
  readonly retrying?: boolean;
  /** New tries of the writer for this key since its first fallback or failure. */
  readonly retries?: number;
  /** The fallback's cause won't pass by itself, so the writer isn't tried again. */
  readonly lasting?: boolean;
}

/** Taking one of the `BRIEF_WRITES_AT_ONCE` writers. */
const isWriting = (slot: BriefSlot) => slot.state.status === "writing" || slot.retrying === true;

/** A card with no brief of a writer's own and no write under way for it. */
const lacksWriterBrief = (slot: BriefSlot) =>
  !isWriting(slot) &&
  (slot.state.status === "failed" ||
    (slot.state.status === "ready" && slot.state.brief.writer.fallback !== undefined));

/** The model that writes briefs and its provider's settings, turned on or off, as text to compare. */
function briefWriterOf(settings: Settings): string {
  const model = settings.ceoBriefModelSelection ?? defaultCeoBriefModelSelection(settings);
  const provider = Object.hasOwn(settings.providerInstances, model.instanceId)
    ? settings.providerInstances[model.instanceId]
    : null;
  return JSON.stringify([model, provider]);
}

/** A fallback or failed brief that has waited long enough for its writer's next try, if one is left. */
function retryDue(slot: BriefSlot, nowMs: number): boolean {
  const { state } = slot;
  const endedAt =
    state.status === "failed"
      ? state.at
      : state.status === "ready" && state.brief.writer.fallback !== undefined
        ? state.brief.writtenAt
        : null;
  const wait = RETRY_WAITS_MS[slot.retries ?? 0];
  return (
    endedAt !== null &&
    slot.lasting !== true &&
    wait !== undefined &&
    nowMs - DateTime.toEpochMillis(DateTime.makeUnsafe(endedAt)) >= wait
  );
}

export class CeoMode extends Context.Service<
  CeoMode,
  {
    /** The line and the fleet, each whole whenever it changes. Fails when the Labs switch is off. */
    readonly subscribe: Stream.Stream<CeoStreamItem, CeoModeError>;
    /** Acts on a card. Skip and open are done at once; the rest commit after the undo window. */
    readonly act: (input: CeoActInput) => Effect.Effect<CeoActResult, CeoModeError>;
    /** Acts on a factory card. Skip is done at once; an answer reaches the factory after the undo window. */
    readonly factoryAct: (input: CeoFactoryActInput) => Effect.Effect<CeoActResult, CeoModeError>;
    readonly undo: (input: CeoUndoInput) => Effect.Effect<CeoUndoResult, CeoModeError>;
  }
>()("t3/ceoMode/CeoMode") {}

const make = Effect.gen(function* () {
  const threads = yield* CeoThreadSource.CeoThreadSource;
  const writer = yield* BriefWriter.BriefWriter;
  const store = yield* CeoStore.CeoStore;
  const offerLog = yield* NextStepOffers.NextStepOfferLog;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const factory = yield* Factory;

  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const mirror: FactoryMirror = { projects: new Map(), tasks: new Map(), asks: new Map() };
  /** Skipped factory cards, in skip order, with the card key they were skipped at. */
  const factorySkipped = new Map<FactoryAskId, string>();
  const factoryPending = new Map<string, FactoryPendingAction>();
  let factoryOn = false;
  let currentFactory: ReadonlyArray<CeoFactoryCard> = [];
  /** What the latest run's last reply says, per thread settled lately by anyone but the user. */
  const settleChecks = new Map<ThreadId, { readonly runId: RunId; readonly reply: ReplySignal }>();
  let confirmedSettles = new Map<ThreadId, string>();
  // A manual check takes a normal writer slot. Until it finishes the card sits out of the line.
  const rechecks = new Map<ThreadId, { key: string; id: string; question: string }>();
  const returned = new Map<ThreadId, string>();
  const skipped = new Map<ThreadId, string>();
  const pending = new Map<string, PendingAction>();
  const results = new Map<string, CeoActResult>();
  const actedAt = new Map<ThreadId, number>();
  /**
   * Threads a card action just sent to, with their `sentKey` from before the send. They stay off
   * the line until it changes, for at most `ACTED_GRACE_MS`, so the card does not come back while
   * the thread takes the command in.
   */
  const awaitingChange = new Map<
    ThreadId,
    { readonly before: string; readonly sentAtMs: number }
  >();
  const briefs = new Map<ThreadId, BriefSlot>();
  /** Null when the request shows no card CEO mode can read. */
  const questions = new Map<RuntimeRequestId, CeoPendingQuestion | null>();
  const tokenSamples = new Map<string, TurnTokenSample>();
  let notes: Array<CeoNote> = [];
  let noteCount = 0;
  let streak = NO_STREAK;
  let enabled = false;
  /** The first full read of the threads is done; until then there is no line to show. */
  let loaded = false;
  let countedSinceMs = 0;
  let lastTickMs: number | null = null;
  let currentCards: ReadonlyArray<CeoCard> = [];
  let workingKey = "";
  let plans: ReadonlyArray<CeoPlanBurn> = [];
  let days: CeoStore.CeoDays | null = null;

  const enabledRef = yield* SubscriptionRef.make(false);
  const lineRef = yield* SubscriptionRef.make<CeoLine | null>(null);
  const fleetRef = yield* SubscriptionRef.make<CeoFleetStats | null>(null);
  const writes = yield* FiberMap.make<ThreadId>();
  const commits = yield* FiberMap.make<string>();
  const fills = yield* FiberMap.make<string>();
  const worker = yield* FiberHandle.make();
  const lock = yield* Semaphore.make(1);
  const factorySync = yield* Semaphore.make(1);
  const fillPermits = yield* Semaphore.make(4);
  /** Serializes turning CEO mode on and off. */
  const switching = yield* Semaphore.make(1);

  const settings = serverSettings.getSettings.pipe(Effect.option);

  const today = DateTime.nowInCurrentZone.pipe(
    DateTime.withCurrentZoneLocal,
    Effect.map((now) => DateTime.formatIsoDate(now)),
  );

  const note = (
    nowMs: number,
    card: Pick<CeoNote, "threadId" | "title" | "askId">,
    kind: CeoNote["kind"],
    text: string,
    actionId?: string,
  ) => {
    noteCount += 1;
    notes = [
      ...notes,
      {
        id: `note-${noteCount}`,
        ...(actionId === undefined ? {} : { actionId }),
        at: iso(nowMs),
        threadId: card.threadId,
        ...(card.askId === undefined ? {} : { askId: card.askId }),
        title: card.title,
        kind,
        text,
      },
    ].slice(-MAX_NOTES);
  };

  const workingShells = () => [...shells.values()].filter(isWorkingShell);

  const questionFor = (shell: OrchestrationV2ThreadShell) => {
    const request = shell.pendingRuntimeRequest;
    return request === null ? null : (questions.get(request.id) ?? null);
  };

  // Options can change without a new run. Reject taps from clients still holding the old list.
  const publicCard = (card: CeoCard): CeoCard => {
    const brief = card.brief.status === "ready" ? card.brief.brief : undefined;
    const refreshId = brief?.refreshId ?? briefs.get(card.threadId)?.recheck?.id;
    const revision = refreshId ? `|refresh:${refreshId}` : "";
    // Summary options are temporary. A retry may replace them without changing the run.
    const fallback = brief?.writer.fallback ? `|fallback:${brief.writtenAt}` : "";
    const key = `${card.briefKey}${revision}${fallback}`;
    // Keep the real request for delivery checks. Neither the screen nor the voice should
    // fall back to reading it as today's decision when the brief has verified its answer.
    if (brief && !brief.writer.fallback && resolvedDecision(card.question, brief)) {
      return {
        ...card,
        briefKey: `${key}|resolved`,
        reason: "idle",
        question: null,
        brief: {
          status: "ready",
          brief: { ...brief, pendingQuestion: null, spokenText: brief.headline },
        },
      };
    }
    return revision || fallback ? { ...card, briefKey: key } : card;
  };

  const toCard = (entry: LineCard): CeoCard => {
    const slot = briefs.get(entry.shell.id);
    const question = questionFor(entry.shell);
    return {
      threadId: entry.shell.id,
      projectId: entry.shell.projectId,
      title: entry.shell.title,
      reason: entry.reason,
      since: iso(entry.sinceMs),
      runId: entry.runId,
      briefKey: entry.briefKey,
      skipped: entry.skipped,
      question,
      questionUnread: entry.shell.pendingRuntimeRequest !== null && question === null,
      brief: slot?.briefKey === entry.briefKey ? slot.state : { status: "queued" },
    };
  };

  /** Reads what a waiting thread asks. A failed read leaves the card without its question. */
  const loadQuestion = Effect.fn("CeoMode.loadQuestion")(function* (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const view = yield* threads.request(threadId, requestId).pipe(
      Effect.catchTags({
        CeoThreadReadError: (error) =>
          Effect.logWarning("CEO mode could not read a question", { threadId, cause: error }).pipe(
            Effect.as(null),
          ),
      }),
    );
    const item = view?.item;
    let question: CeoPendingQuestion | null = null;
    if (view !== null && item?.type === "approval_request") {
      question = {
        requestId,
        kind: "approval",
        text: requestAlertText(item) ?? "The agent wants your approval.",
        questionId: null,
        choices: [],
        acceptsTypedAnswer: false,
        answeredBy: "thread",
      };
    } else if (view !== null && item?.type === "user_input_request") {
      const [first, ...others] = item.questions;
      const answerable = view.answer === "live" && first !== undefined && others.length === 0;
      const choices =
        answerable && first.multiSelect !== true
          ? first.options.map((option) => ({ label: option.label }))
          : [];
      const acceptsTypedAnswer = answerable && first.allowCustomAnswer !== false;
      question = {
        requestId,
        kind: "question",
        text: requestAlertText(item) ?? "The agent asked you something.",
        questionId: answerable ? first.id : null,
        ...(others.length > 0 ? { multipleQuestions: true } : {}),
        choices,
        acceptsTypedAnswer,
        answeredBy:
          view.answer === "message"
            ? "message"
            : choices.length > 0 || acceptsTypedAnswer
              ? "card"
              : "thread",
      };
    }
    questions.set(requestId, question);
  });

  /** Reads what a settled thread's last reply says. A failed read counts as saying nothing. */
  const checkSettle = Effect.fn("CeoMode.checkSettle")(function* (
    shell: OrchestrationV2ThreadShell,
    runId: RunId,
  ) {
    const reply = yield* threads.lastReply(shell.id, runId).pipe(
      Effect.catchTags({
        CeoThreadReadError: (error) =>
          Effect.logWarning("CEO mode could not read a settled thread's reply", {
            threadId: shell.id,
            cause: error,
          }).pipe(Effect.as(undefined)),
      }),
    );
    settleChecks.set(shell.id, { runId, reply: replySignal(reply) });
  });

  /** The quick check against the thread as it is now, so a pull request that merges changes it. */
  const settledSignalFor = (shell: OrchestrationV2ThreadShell, nowMs: number) => {
    const check = settleChecks.get(shell.id);
    return check === undefined || check.runId !== shell.latestRunId
      ? null
      : settledTooEarlySignal({ shell, nowMs, reply: check.reply });
  };

  // Each read runs once per key and records its answer, failure included, then rebuilds. A few at
  // a time: the first pass reads every thread an agent or a rule settled in the last week.
  const fill = (key: string, effect: Effect.Effect<void>) =>
    FiberMap.run(
      fills,
      key,
      fillPermits
        .withPermits(1)(effect)
        .pipe(Effect.andThen(Effect.suspend(() => rebuild()))),
      { onlyIfMissing: true },
    );

  const startFills = Effect.fn("CeoMode.startFills")(function* (nowMs: number) {
    for (const shell of shells.values()) {
      const request = shell.pendingRuntimeRequest;
      if (request !== null && !questions.has(request.id)) {
        yield* fill(`question:${request.id}`, loadQuestion(shell.id, request.id));
      }
      const runId = shell.latestRunId;
      if (
        runId !== null &&
        !isFactoryThreadId(shell.id) &&
        isRecentSettleNotByUser(shell, nowMs) &&
        settleChecks.get(shell.id)?.runId !== runId
      ) {
        yield* fill(`settle:${shell.id}:${runId}`, checkSettle(shell, runId));
      }
    }
  });

  const writeBrief = Effect.fn("CeoMode.writeBrief")(
    function* (entry: LineCard) {
      const threadId = entry.shell.id;
      const startedAtMs = yield* Clock.currentTimeMillis;
      const check = rechecks.get(threadId);
      const recheck = check ?? briefs.get(threadId)?.recheck;
      const request = entry.shell.pendingRuntimeRequest;
      if (request !== null && (recheck !== undefined || !questions.has(request.id)))
        yield* loadQuestion(threadId, request.id);
      const written = yield* Effect.gen(function* () {
        const current = yield* serverSettings.getSettings;
        const result = yield* writer.write({
          thread: entry.shell,
          ...(recheck !== undefined ? { recheck: recheck.question } : {}),
          reason: entry.reason,
          briefKey: entry.briefKey,
          runId: entry.runId,
          question: questionFor(entry.shell),
          modelSelection: current.ceoBriefModelSelection ?? defaultCeoBriefModelSelection(current),
          settledSignal: settledSignalFor(entry.shell, startedAtMs),
        });
        // Every writer's output meets the card's limits, such as 4 options of 48 characters.
        return { ...result, content: yield* validateContent(result.content) };
      }).pipe(Effect.exit);
      const endedAtMs = yield* Clock.currentTimeMillis;
      // A newer state of the thread took the slot; its own write covers it.
      const slot = briefs.get(threadId);
      if (slot?.briefKey !== entry.briefKey) return;
      // A new try of the writer counts once it ends, brief or not, so a cancelled one doesn't.
      const retries = slot.retrying === true ? (slot.retries ?? 0) + 1 : slot.retries;
      if (Exit.isSuccess(written)) {
        const brief: CeoBrief = {
          ...written.value.content,
          threadId,
          briefKey: entry.briefKey,
          fromRunId: entry.runId,
          writtenAt: iso(endedAtMs),
          ...(recheck ? { refreshId: recheck.id } : {}),
          ...(recheck !== undefined &&
          (written.value.writerKind === "summary" || written.value.fallback)
            ? { unverified: [recheck.question] }
            : {}),
          writer: {
            kind: written.value.writerKind,
            modelSelection: written.value.modelSelection,
            durationMs: Math.max(0, endedAtMs - startedAtMs),
            ...(written.value.fallback === undefined ? {} : { fallback: written.value.fallback }),
          },
        };
        briefs.set(threadId, {
          briefKey: entry.briefKey,
          state: { status: "ready", brief },
          ...(retries === undefined ? {} : { retries }),
          ...(written.value.lasting === true ? { lasting: true } : {}),
          ...(written.value.fallback && recheck !== undefined ? { recheck } : {}),
        });
        // A fallback is retried later, so only a writer's own brief outlives this process.
        if (brief.writer.fallback === undefined) yield* store.putBrief(brief);
      } else {
        yield* Effect.logWarning("CEO mode brief failed", { threadId, cause: written.cause });
        briefs.set(threadId, {
          briefKey: entry.briefKey,
          state: {
            status: "failed",
            message: "The brief could not be written.",
            at: iso(endedAtMs),
          },
          ...(recheck !== undefined ? { recheck } : {}),
          ...(retries === undefined ? {} : { retries }),
        });
      }
      if (check && check === rechecks.get(threadId)) {
        rechecks.delete(threadId);
        returned.set(threadId, entry.briefKey);
      }
      yield* rebuild();
    },
    // A write that ends without a brief, cancelled or crashed, frees its writer for the next card.
    (effect, entry) =>
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const slot = briefs.get(entry.shell.id);
            if (slot?.briefKey !== entry.briefKey) return;
            if (slot.state.status === "writing") briefs.delete(entry.shell.id);
            // The fallback or failure stays, and the uncounted try runs again on a later pass.
            else if (slot.retrying === true)
              briefs.set(entry.shell.id, { ...slot, retrying: false });
          }),
        ),
      ),
  );

  /**
   * Keeps briefs written for the first cards of the line, up to the read-ahead depth: front of the
   * line first, at most `BRIEF_WRITES_AT_ONCE` at a time, so a new card at the front takes the next
   * free writer. A write for a card that left the first cards, or whose thread moved on, is
   * cancelled. It runs whenever CEO mode is on, so briefs are ready before anyone opens it.
   */
  const readAhead = Effect.fn("CeoMode.readAhead")(function* (
    line: ReadonlyArray<LineCard>,
    nowMs: number,
  ) {
    const depth = Option.match(yield* settings, {
      onNone: () => 0,
      onSome: (value) => value.ceoReadAheadDepth,
    });
    const front = [
      ...line.filter((entry) => rechecks.has(entry.shell.id)),
      ...line.filter((entry) => !rechecks.has(entry.shell.id)).slice(0, depth),
    ];
    const wanted = new Map(front.map((entry) => [entry.shell.id, entry.briefKey]));
    const outdated = [...briefs].flatMap(([threadId, slot]) =>
      isWriting(slot) && wanted.get(threadId) !== slot.briefKey ? [threadId] : [],
    );
    for (const threadId of outdated) yield* FiberMap.remove(writes, threadId);
    let writing = [...briefs.values()].filter(isWriting).length;
    // A user waiting for a check takes priority over speculative work at the back.
    const waiting = front.filter(
      ({ shell }) => rechecks.has(shell.id) && !briefs.has(shell.id),
    ).length;
    for (let i = front.length - 1; i >= 0 && writing + waiting > BRIEF_WRITES_AT_ONCE; i--) {
      const id = front[i]!.shell.id;
      const slot = briefs.get(id);
      if (!slot || !isWriting(slot) || rechecks.has(id)) continue;
      yield* FiberMap.remove(writes, id);
      writing--;
    }
    let storedBriefMovesACard = false;
    for (const entry of front) {
      const threadId = entry.shell.id;
      const slot = briefs.get(threadId);
      if (slot?.briefKey === entry.briefKey) {
        if (writing < BRIEF_WRITES_AT_ONCE && !isWriting(slot) && retryDue(slot, nowMs)) {
          writing += 1;
          briefs.set(threadId, { ...slot, retrying: true });
          yield* FiberMap.run(writes, threadId, writeBrief(entry));
        }
        continue;
      }
      const cached = rechecks.has(threadId)
        ? Option.none()
        : yield* store.getBrief(threadId, entry.briefKey);
      if (Option.isSome(cached)) {
        storedBriefMovesACard ||=
          (entry.reason === "settled_too_early" && recommendsLeavingSettled(cached.value)) ||
          (entry.reason === "waiting" &&
            resolvedDecision(questionFor(entry.shell), cached.value) === "complete");
        briefs.set(threadId, {
          briefKey: entry.briefKey,
          state: { status: "ready", brief: cached.value },
        });
        continue;
      }
      if (writing >= BRIEF_WRITES_AT_ONCE) continue;
      writing += 1;
      briefs.set(threadId, {
        briefKey: entry.briefKey,
        state: { status: "writing", startedAt: iso(nowMs) },
      });
      yield* FiberMap.run(writes, threadId, writeBrief(entry));
    }
    return storedBriefMovesACard;
  });

  const publishFleet = Effect.fn("CeoMode.publishFleet")(function* (nowMs: number) {
    if (!enabled) return;
    for (const [key, sample] of tokenSamples) {
      if (sample.completedAtMs < nowMs - TOKEN_WINDOW_MINUTES * 60_000) tokenSamples.delete(key);
    }
    if (days === null) return;
    const next: CeoFleetStats = {
      asOf: iso(nowMs),
      working: workingShells().map((shell) => {
        const started = shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? null;
        return {
          threadId: shell.id,
          projectId: shell.projectId,
          title: shell.title,
          startedAt: started === null ? null : DateTime.formatIso(started),
        };
      }),
      tokensPerMinute: tokensPerMinute(tokenSamples.values(), nowMs),
      tokenWindowMinutes: TOKEN_WINDOW_MINUTES,
      tokensCountedSince: iso(countedSinceMs),
      plans,
      streak: currentStreak(streak, nowMs),
      today: days.today,
      records: days.records,
    };
    yield* SubscriptionRef.update(fleetRef, (previous) =>
      previous !== null && sameExceptTime(previous, next) ? previous : next,
    );
  });

  /** Saves a new high for today's working threads when it happens, so no short peak is lost. */
  const recordPeak = Effect.fn("CeoMode.recordPeak")(function* (working: number, nowMs: number) {
    if (days === null) return;
    const day = yield* today;
    if (days.today.day === day && working <= days.today.peakWorking) return;
    yield* store.addToDay(day, { peakWorking: working }, iso(nowMs));
    days = yield* store.days(day);
  });

  /**
   * The factory's open asks to the user as cards, placed among the thread cards, behind the first
   * `broughtBack` of them: the threads the user asked to see again.
   */
  const factoryCards = (
    threadCards: ReadonlyArray<CeoCard>,
    broughtBack: number,
  ): ReadonlyArray<CeoFactoryCard> => {
    if (!factoryOn) return [];
    const answering = new Set([...factoryPending.values()].map((action) => action.card.askId));
    const unplaced = [...mirror.asks.values()].flatMap((ask) => {
      if (answering.has(ask.id)) return [];
      const card = factoryCardOf({
        ask,
        project: mirror.projects.get(ask.projectId),
        tasks: mirror.tasks,
        skipped: factorySkipped,
      });
      return card === null ? [] : [card];
    });
    // A skip lasts until the ask changes.
    const keys = new Map(unplaced.map((card) => [card.askId, card.cardKey]));
    for (const [askId, cardKey] of factorySkipped) {
      if (keys.get(askId) !== cardKey) factorySkipped.delete(askId);
    }
    return placeFactoryCards(threadCards, unplaced, [...factorySkipped.keys()], broughtBack);
  };

  /**
   * Whether an answer still fits the card it was given on: the ask is open, unchanged since then,
   * and its project still takes answers. A reopened ask keeps its id but not its card key.
   */
  const answerStillFits = (action: FactoryPendingAction): boolean => {
    const ask = factoryOn ? mirror.asks.get(action.card.askId) : undefined;
    if (ask === undefined) return false;
    const card = factoryCardOf({
      ask,
      project: mirror.projects.get(ask.projectId),
      tasks: mirror.tasks,
      skipped: factorySkipped,
    });
    return card?.cardKey === action.card.cardKey;
  };

  const noteFactoryStale = (nowMs: number, action: FactoryPendingAction, reason: string) => {
    const about = factoryNoteAbout(action.card);
    note(
      nowMs,
      about,
      "stale",
      `${about.title}: nothing was done because ${reason}.`,
      action.actionId,
    );
  };

  /** Cancels each waiting answer whose ask closed or changed before it was sent. Under the line lock. */
  const dropStaleAnswers = Effect.fn("CeoMode.dropStaleAnswers")(function* (nowMs: number) {
    // Deleting the entry being visited is safe while iterating a Map.
    for (const action of factoryPending.values()) {
      if (action.committing || answerStillFits(action)) continue;
      yield* FiberMap.remove(commits, action.actionId);
      factoryPending.delete(action.actionId);
      noteFactoryStale(nowMs, action, factoryOn ? "the factory moved on" : "the factory is off");
    }
  });

  const rebuildUnlocked = Effect.fn("CeoMode.rebuild")(function* () {
    if (!enabled || !loaded) return;
    const nowMs = yield* Clock.currentTimeMillis;
    notes = notes.filter(
      (entry) => nowMs - DateTime.toEpochMillis(DateTime.makeUnsafe(entry.at)) <= NOTE_TTL_MS,
    );
    yield* dropStaleAnswers(nowMs);
    const settledTooEarly = new Set<ThreadId>();
    for (const threadId of settleChecks.keys()) {
      const shell = shells.get(threadId);
      if (shell === undefined) {
        settleChecks.delete(threadId);
      } else if (
        settledSignalFor(shell, nowMs) !== null &&
        confirmedSettles.get(threadId) !== ceoBriefKey(shell)
      ) {
        settledTooEarly.add(threadId);
      }
    }
    const held = new Set([...pending.values()].map((action) => action.card.threadId));
    for (const [threadId, sent] of awaitingChange) {
      const shell = shells.get(threadId);
      const unchanged = shell !== undefined && sentKey(shell) === sent.before;
      if (unchanged && nowMs - sent.sentAtMs <= ACTED_GRACE_MS) held.add(threadId);
      else awaitingChange.delete(threadId);
    }
    const order = () => {
      const leaveSettled = new Map<ThreadId, string>();
      // Removing a resolved decision only affects the line. It sends no answer and never
      // settles a thread. A new run or request changes the key and brings the thread back.
      const hidden = new Set(held);
      for (const [threadId, slot] of briefs) {
        if (slot.state.status !== "ready") continue;
        const brief = slot.state.brief;
        if (recommendsLeavingSettled(brief)) leaveSettled.set(threadId, slot.briefKey);
        const shell = shells.get(threadId);
        if (
          shell?.pendingRuntimeRequest &&
          !shell.hasActionableProposedPlan &&
          !brief.writer.fallback &&
          !returned.has(threadId) &&
          slot.briefKey === ceoBriefKey(shell) &&
          resolvedDecision(questionFor(shell), brief) === "complete"
        ) {
          hidden.add(threadId);
        }
      }
      return buildLine({
        // The factory raises its own cards for what its threads need from the user, except a
        // prompt only the user can answer.
        threads: [...shells.values()].filter(
          (shell) => !isFactoryThreadId(shell.id) || shell.pendingRuntimeRequest !== null,
        ),
        nowMs,
        settledTooEarly,
        skipped,
        held: hidden,
        leaveSettled,
      });
    };
    let line = order();
    const keys = new Map(line.map((entry) => [entry.shell.id, entry.briefKey]));
    for (const [threadId, check] of rechecks) {
      if (keys.get(threadId) !== check.key) rechecks.delete(threadId);
    }
    for (const [threadId, key] of returned) {
      if (keys.get(threadId) !== key) returned.delete(threadId);
    }
    // A skip lasts until the thread changes.
    for (const [threadId, briefKey] of skipped) {
      if (!line.some((entry) => entry.shell.id === threadId && entry.briefKey === briefKey)) {
        skipped.delete(threadId);
      }
    }
    // A stored brief just read for the front of the line can send its card to the back.
    while (yield* readAhead(line, nowMs)) line = order();
    yield* startFills(nowMs);
    const cards = line.filter((entry) => !rechecks.has(entry.shell.id)).map(toCard);
    cards.sort((a, b) => Number(returned.has(b.threadId)) - Number(returned.has(a.threadId)));
    const inLine = new Set(cards.map((card) => card.threadId));
    for (const previous of currentCards) {
      if (inLine.has(previous.threadId) || held.has(previous.threadId)) continue;
      const shell = shells.get(previous.threadId);
      const acted = actedAt.get(previous.threadId);
      if (
        shell !== undefined &&
        isWorkingShell(shell) &&
        (acted === undefined || nowMs - acted > ACTED_GRACE_MS)
      ) {
        note(
          nowMs,
          previous,
          "started_running",
          `${previous.title} started running and left the line.`,
        );
      }
    }
    currentCards = cards;
    currentFactory = factoryCards(
      cards,
      cards.filter((card) => returned.has(card.threadId)).length,
    );
    const working = workingShells();
    const next: CeoLine = {
      asOf: iso(nowMs),
      cards: cards.map(publicCard),
      ...(currentFactory.length > 0 ? { factory: currentFactory } : {}),
      ...(rechecks.size
        ? {
            checking: line
              .filter((entry) => rechecks.has(entry.shell.id))
              .map((entry) => entry.shell.title),
          }
        : {}),
      toGo: cards.length + currentFactory.length,
      working: working.length,
      pending: [
        ...[...pending.values()].map((action) => ({
          actionId: action.actionId,
          threadId: action.card.threadId,
          title: action.card.title,
          summary: pendingSummary(action.plan),
          commitsAt: iso(action.commitsAtMs),
        })),
        ...[...factoryPending.values()].map((action) => ({
          actionId: action.actionId,
          threadId: action.card.leadThreadId,
          askId: action.card.askId,
          title: factoryCardTitle(action.card),
          summary: action.summary,
          commitsAt: iso(action.commitsAtMs),
        })),
      ],
      notes,
    };
    // `update` publishes even an unchanged value, so a line goes out only when it changed.
    yield* SubscriptionRef.updateSome(lineRef, (previous) =>
      previous !== null && sameExceptTime(previous, next) ? Option.none() : Option.some(next),
    );
    // The fleet goes out on every tick, and between ticks only when the working set changed.
    const nextWorkingKey = working.map((shell) => shell.id).join(",");
    if (nextWorkingKey !== workingKey) {
      workingKey = nextWorkingKey;
      yield* recordPeak(working.length, nowMs);
      yield* publishFleet(nowMs);
    }
  });

  // Annotated: the line's readers rebuild it when they finish, which TypeScript cannot infer.
  const rebuild = (): Effect.Effect<void> => lock.withPermits(1)(rebuildUnlocked());

  /** Adds the time since the last tick to today's working hours and rereads the plans. */
  const fleetTick = Effect.fn("CeoMode.fleetTick")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const day = yield* today;
    const working = workingShells().length;
    const elapsed =
      lastTickMs === null ? 0 : Math.min(MAX_TICK_MS, Math.max(0, nowMs - lastTickMs));
    lastTickMs = nowMs;
    yield* store.addToDay(day, { workingMs: working * elapsed, peakWorking: working }, iso(nowMs));
    plans = planBurns({ ...(yield* threads.limits), nowMs });
    // Read under the lock, so it can't undo a peak the line saved meanwhile.
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        days = yield* store.days(day);
        yield* publishFleet(nowMs);
      }),
    );
  });

  const loadAll = Effect.fn("CeoMode.loadAll")(function* () {
    const all = yield* threads.shells();
    const nowMs = yield* Clock.currentTimeMillis;
    shells.clear();
    for (const shell of all) if (tracked(shell, nowMs)) shells.set(shell.id, shell);
  });

  const refreshThreads = Effect.fn("CeoMode.refreshThreads")(function* (
    threadIds: ReadonlySet<ThreadId>,
  ) {
    const fetched = yield* threads.shells([...threadIds]);
    const nowMs = yield* Clock.currentTimeMillis;
    const byId = new Map(fetched.map((shell) => [shell.id, shell]));
    for (const threadId of threadIds) {
      const shell = byId.get(threadId);
      if (shell !== undefined && tracked(shell, nowMs)) shells.set(threadId, shell);
      else shells.delete(threadId);
    }
  });

  const onChanges = Effect.fn("CeoMode.onChanges")(function* (
    changes: ReadonlyArray<CeoThreadSource.CeoThreadChange>,
  ) {
    const changed = new Set<ThreadId>();
    for (const change of changes) {
      if (change.kind === "tokens") tokenSamples.set(change.turnId, change.sample);
      else changed.add(change.threadId);
    }
    // Token counts alone change only the fleet, which goes out on the next tick.
    if (changed.size === 0) return;
    yield* refreshThreads(changed);
    yield* rebuild();
  });

  const logFailure = (message: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning(message, { cause }),
    );

  /**
   * Rereads the factory when it was off, or on a resync, and empties it once it is off. Events
   * wait while a snapshot is read, so an older snapshot never replaces a newer event.
   */
  const syncFactory = (full: boolean) =>
    factorySync.withPermits(1)(
      Effect.gen(function* () {
        const on = yield* factory.enabled;
        if (on && factoryOn && !full) return false;
        const snapshot = on
          ? yield* factory.snapshot.pipe(
              Effect.catchTags({
                FactoryError: (error) =>
                  error.reason === "disabled"
                    ? Effect.succeed(null)
                    : Effect.logWarning("CTO mode could not read the factory", {
                        cause: error,
                      }).pipe(Effect.as(undefined)),
              }),
            )
          : null;
        if (snapshot === undefined) return false;
        if (snapshot === null && !factoryOn) return false;
        mirrorSnapshot(mirror, snapshot);
        factoryOn = snapshot !== null;
        if (!factoryOn) factorySkipped.clear();
        return true;
      }),
    );

  const onFactoryEvents = Effect.fn("CeoMode.onFactoryEvents")(function* (
    events: ReadonlyArray<FactoryEvent>,
  ) {
    const changed = yield* factorySync.withPermits(1)(
      Effect.sync(() => events.reduce((any, event) => mirrorEvent(mirror, event) || any, false)),
    );
    // The factory was just turned on: read all of it rather than wait for the next tick.
    const loadedNow = factoryOn ? false : yield* syncFactory(true);
    if (changed || loadedNow) yield* rebuild();
  });

  const run = Effect.gen(function* () {
    yield* threads.changes.pipe(
      Stream.groupedWithin(512, CHANGE_BATCH),
      Stream.runForEach((changes) =>
        onChanges(Array.from(changes)).pipe(logFailure("CEO mode missed a thread update")),
      ),
      Effect.forkChild,
    );
    yield* factory.events.pipe(
      Stream.groupedWithin(512, CHANGE_BATCH),
      Stream.runForEach((events) =>
        onFactoryEvents(Array.from(events)).pipe(logFailure("CTO mode missed a factory update")),
      ),
      Effect.forkChild,
    );
    confirmedSettles = new Map(yield* store.confirmedSettles);
    countedSinceMs = yield* Clock.currentTimeMillis;
    let ticks = 0;
    const tick = Effect.gen(function* () {
      // Until the first full read succeeds, each tick tries it again.
      const resync = !loaded || ticks % RESYNC_TICKS === 0;
      if (resync) {
        yield* loadAll();
        loaded = true;
      }
      yield* syncFactory(resync);
      ticks += 1;
      yield* fleetTick();
      yield* rebuild();
    }).pipe(logFailure("CEO mode tick failed"));
    yield* tick;
    return yield* Effect.forever(Effect.sleep(TICK).pipe(Effect.andThen(tick)));
  });

  // Runs under the line lock, so an action cannot schedule a commit after it.
  const stop = Effect.gen(function* () {
    yield* FiberHandle.clear(worker);
    yield* FiberMap.clear(writes);
    yield* FiberMap.clear(commits);
    yield* FiberMap.clear(fills);
    loaded = false;
    shells.clear();
    settleChecks.clear();
    skipped.clear();
    rechecks.clear();
    returned.clear();
    pending.clear();
    factoryPending.clear();
    factorySkipped.clear();
    mirrorSnapshot(mirror, null);
    factoryOn = false;
    currentFactory = [];
    results.clear();
    actedAt.clear();
    awaitingChange.clear();
    briefs.clear();
    questions.clear();
    tokenSamples.clear();
    notes = [];
    currentCards = [];
    workingKey = "";
    days = null;
    lastTickMs = null;
    streak = NO_STREAK;
    yield* SubscriptionRef.set(lineRef, null);
    yield* SubscriptionRef.set(fleetRef, null);
  });

  const setEnabled = (on: boolean) =>
    switching.withPermits(1)(
      Effect.suspend(() => {
        if (on === enabled) return Effect.void;
        enabled = on;
        return SubscriptionRef.set(enabledRef, on).pipe(
          Effect.andThen(
            on ? FiberHandle.run(worker, run).pipe(Effect.asVoid) : lock.withPermits(1)(stop),
          ),
        );
      }),
    );

  /** Whether CEO mode is on, starting it when its switch is on and it has not started yet. */
  const ensureEnabled = Effect.gen(function* () {
    if (enabled) return true;
    const current = yield* settings;
    if (Option.isNone(current) || !current.value.ceoModeEnabled) return false;
    yield* setEnabled(true);
    return true;
  });

  // Off, CEO mode does nothing, not even count the fleet.
  yield* forkParked(
    Effect.gen(function* () {
      const initial = yield* settings;
      if (Option.isSome(initial)) yield* setEnabled(initial.value.ceoModeEnabled);
      let writer = Option.match(initial, { onNone: () => "", onSome: briefWriterOf });
      // A new read-ahead depth starts or cancels briefs at once instead of on the next tick. A new
      // brief model, or its provider turned on, writes every card without a writer's brief again,
      // its tries starting over.
      yield* serverSettings.streamChanges.pipe(
        Stream.map((value) => ({
          on: value.ceoModeEnabled,
          depth: value.ceoReadAheadDepth,
          writer: briefWriterOf(value),
          factory: value.factory.enabled,
        })),
        Stream.changesWith(
          (left, right) =>
            left.on === right.on &&
            left.depth === right.depth &&
            left.writer === right.writer &&
            left.factory === right.factory,
        ),
        Stream.runForEach((next) =>
          Effect.gen(function* () {
            // The factory's cards come or go at once, and answers waiting on them are dropped.
            if (next.factory !== factoryOn && enabled) yield* syncFactory(false);
            if (next.writer !== writer) {
              writer = next.writer;
              yield* lock.withPermits(1)(
                Effect.sync(() => {
                  for (const [threadId, slot] of briefs) {
                    if (lacksWriterBrief(slot)) briefs.delete(threadId);
                  }
                }),
              );
            }
            yield* next.on === enabled ? rebuild() : setEnabled(next.on);
          }),
        ),
      );
    }),
  );

  const subscribe: CeoMode["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      if (!(yield* ensureEnabled)) return yield* new CeoModeError({ reason: "disabled" });
      yield* rebuild();
      const lineChanges = SubscriptionRef.changes(lineRef).pipe(
        Stream.filter((line): line is CeoLine => line !== null),
      );
      const toItem = (line: CeoLine): CeoStreamItem => ({ kind: "line", line });
      // The current line goes out before anything else, so a client never shows the fleet alone.
      let first: CeoLine | null = null;
      const firstLine = lineChanges.pipe(
        Stream.take(1),
        Stream.tap((line) =>
          Effect.sync(() => {
            first = line;
          }),
        ),
        Stream.map(toItem),
      );
      const laterLines = lineChanges.pipe(
        Stream.dropWhile((line) => line === first),
        Stream.map(toItem),
      );
      const fleets = SubscriptionRef.changes(fleetRef).pipe(
        Stream.filter((fleet): fleet is CeoFleetStats => fleet !== null),
        Stream.map((fleet): CeoStreamItem => ({ kind: "fleet", fleet })),
      );
      // Turning the switch off ends every open line, so no client keeps showing a stale one.
      const turnedOff = SubscriptionRef.changes(enabledRef).pipe(
        Stream.filter((on) => !on),
        Stream.mapEffect(() => Effect.fail(new CeoModeError({ reason: "disabled" }))),
      );
      return Stream.merge(Stream.concat(firstLine, Stream.merge(laterLines, fleets)), turnedOff);
    }),
  );

  const remember = (clientActionId: string, result: CeoActResult) => {
    results.set(clientActionId, result);
    if (results.size > REMEMBERED_ACTIONS) {
      const oldest = results.keys().next().value;
      if (oldest !== undefined) results.delete(oldest);
    }
    return result;
  };

  const recordOutcome = (input: {
    readonly actionId: string;
    readonly card: CeoCard;
    readonly brief: CeoBrief | null;
    readonly offered: CommitPlan["offered"] | null;
    readonly outcome: NextStepOffers.NextStepOutcome;
    readonly nowMs: number;
  }) =>
    offerLog.recordCardOutcome({
      actionId: input.actionId,
      threadId: input.card.threadId,
      projectId: input.card.projectId,
      threadTitle: input.card.title,
      offeredAt: input.brief?.writtenAt ?? input.card.since,
      offered:
        input.offered ??
        (input.brief?.options ?? []).map((option) => ({
          label: option.label,
          message: option.messageToThread ?? "",
          detail: option.after,
        })),
      modelSelection: input.brief?.writer.modelSelection ?? null,
      durationMs: input.brief?.writer.durationMs ?? 0,
      outcome: input.outcome,
      at: iso(input.nowMs),
    });

  const snoozeDefault = DateTime.nowInCurrentZone.pipe(
    DateTime.withCurrentZoneLocal,
    Effect.map((now) => snoozeUntilTomorrow(SNOOZE_TOMORROW, now)),
  );

  /** A request's state, for a step that answers it or snoozes the thread while it waits. */
  const questionView = (threadId: ThreadId, requestId: RuntimeRequestId) =>
    threads
      .request(threadId, requestId)
      .pipe(
        Effect.map((view) =>
          view.questions === null
            ? undefined
            : { pending: view.pending, questions: view.questions },
        ),
      );

  const stepView = Effect.fn("CeoMode.stepView")(function* (threadId: ThreadId, step: CeoStep) {
    if (step.kind === "snoozeAfterSend") return {} satisfies QuickReplyThreadView;
    if (step.kind === "snoozeWaiting") {
      return {
        runs: yield* threads.runs(threadId),
        question: yield* questionView(threadId, step.requestId),
      } satisfies QuickReplyThreadView;
    }
    if (step.requestId !== undefined) {
      const request = yield* threads.request(threadId, step.requestId);
      if (!request.pending || request.answer !== "message" || !request.questions) return {};
      return {
        question: { pending: true, questions: request.questions },
        runs: yield* threads.runs(threadId, true),
      } satisfies QuickReplyThreadView;
    }
    const action = step.action;
    if (action.kind === "choice" || action.kind === "answer") {
      return {
        question: yield* questionView(threadId, action.requestId),
      } satisfies QuickReplyThreadView;
    }
    return { runs: yield* threads.runs(threadId) } satisfies QuickReplyThreadView;
  });

  /**
   * Sends the action's commands in order, stopping at the first the thread has moved past. A
   * failure after a command went out ends the action as sent, with the failure kept.
   */
  const sendSteps = Effect.fn("CeoMode.sendSteps")(function* (action: PendingAction) {
    const of = action.plan.steps.length;
    let sent = 0;
    let detail: string | null = null;
    for (const [index, step] of action.plan.steps.entries()) {
      let snoozeUntil = "";
      if (step.kind !== "quickReply" || step.action.kind === "snooze") {
        const own = step.snoozeUntil ?? null;
        if (own !== null && !isAhead(own, yield* Clock.currentTimeMillis)) {
          // Due already: after a message, the thread comes back when the run it started ends.
          if (step.kind === "snoozeAfterSend") {
            detail = "its snooze time had passed, so it was not snoozed";
            continue;
          }
          detail = "its snooze time had passed, so it sleeps until 8 AM tomorrow";
          snoozeUntil = yield* snoozeDefault;
        } else {
          snoozeUntil = own ?? (yield* snoozeDefault);
        }
      }
      const delivered = yield* Effect.gen(function* () {
        const command = ceoStepCommand(step, {
          threadId: action.card.threadId,
          key: `${action.actionId}:${index}`,
          view: yield* stepView(action.card.threadId, step),
          snoozeUntil,
        });
        return command === null ? ("stale" as const) : yield* threads.send(command, action.source);
      }).pipe(Effect.exit);
      const unfinished =
        step.kind === "snoozeAfterSend" ? "sent, but not snoozed" : "sent, but not finished";
      if (Exit.isFailure(delivered)) {
        if (sent === 0) return yield* Effect.failCause(delivered.cause);
        return { sent, of, detail: unfinished, failure: delivered.cause };
      }
      if (delivered.value === "stale") {
        if (sent > 0) detail = unfinished;
        break;
      }
      sent += 1;
    }
    return { sent, of, detail, failure: null };
  });

  const commit = Effect.fn("CeoMode.commit")(function* (actionId: string) {
    // Under the lock, so an undo either cancels the commit first or sees that it started.
    const started = yield* lock.withPermits(1)(
      Effect.sync(() => {
        const found = pending.get(actionId);
        if (found === undefined) return undefined;
        found.committing = true;
        const shell = shells.get(found.card.threadId);
        return { action: found, before: shell === undefined ? null : sentKey(shell) };
      }),
    );
    if (started === undefined) return;
    const { action, before } = started;
    const result = yield* sendSteps(action).pipe(Effect.exit);
    const nowMs = yield* Clock.currentTimeMillis;
    const day = yield* today;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        pending.delete(actionId);
        const { card, plan } = action;
        const shell = shells.get(card.threadId);
        // An action that sends nothing has only the card to go by, so the card must still be current.
        const movedOn =
          plan.steps.length === 0 && (shell === undefined || ceoBriefKey(shell) !== card.briefKey);
        if (Exit.isFailure(result)) {
          yield* Effect.logWarning("CEO mode action failed", { actionId, cause: result.cause });
          note(nowMs, card, "failed", `${card.title}: ${pendingSummary(plan)} failed.`, actionId);
        } else if (movedOn || (result.value.sent === 0 && result.value.of > 0)) {
          note(
            nowMs,
            card,
            "stale",
            `${card.title}: nothing was done because the thread moved on.`,
            actionId,
          );
        } else {
          const { sent, detail, failure } = result.value;
          if (failure !== null) {
            yield* Effect.logWarning("CEO mode action was sent, but a later step failed", {
              actionId,
              cause: failure,
            });
          }
          actedAt.set(card.threadId, nowMs);
          if (sent > 0 && before !== null) {
            awaitingChange.set(card.threadId, { before, sentAtMs: nowMs });
          }
          if (plan.backOfLine) {
            skipped.delete(card.threadId);
            skipped.set(card.threadId, card.briefKey);
          }
          if (plan.confirmsSettle && card.reason === "settled_too_early") {
            confirmedSettles.set(card.threadId, card.briefKey);
            yield* store.confirmSettled(card.threadId, card.briefKey, iso(nowMs));
          }
          streak = extendStreak(streak, nowMs);
          yield* store.addToDay(day, { cardsAnswered: 1, bestStreak: streak.count }, iso(nowMs));
          // The answer counts on the fleet now, not on the next tick.
          days = yield* store.days(day);
          yield* publishFleet(nowMs);
          yield* recordOutcome({
            actionId,
            card,
            brief: action.brief,
            offered: plan.offered,
            outcome: plan.outcome,
            nowMs,
          });
          const step = plan.steps[0];
          const summary =
            step?.kind === "quickReply" &&
            step.action.kind === "reply" &&
            !plan.summary.startsWith("Sent: ") &&
            detail === null
              ? `Sent: ${plan.summary}`
              : plan.summary;
          note(nowMs, card, "sent", detail === null ? summary : `${summary} (${detail})`, actionId);
        }
        yield* rebuildUnlocked();
      }),
    );
  });

  /** What an action on a card does, decided under the line lock against the line as it is. */
  const decide = Effect.fn("CeoMode.decide")(function* (input: CeoActInput) {
    const card = currentCards.find((candidate) => candidate.threadId === input.threadId);
    if (card === undefined || publicCard(card).briefKey !== input.briefKey) {
      return {
        outcome: "stale",
        reason: "The thread changed since this card was shown.",
      } satisfies CeoActResult;
    }
    const brief = card.brief.status === "ready" ? card.brief.brief : null;
    if (input.action.kind === "refresh") {
      yield* FiberMap.remove(writes, card.threadId);
      briefs.delete(card.threadId);
      returned.delete(card.threadId);
      skipped.delete(card.threadId);
      rechecks.set(card.threadId, {
        key: card.briefKey,
        id: input.clientActionId,
        question: input.action.question ?? "What has changed since the last check?",
      });
      yield* rebuildUnlocked();
      return { outcome: "done" } satisfies CeoActResult;
    }
    const plan = planCeoAction(input.action, {
      threadId: card.threadId,
      runId: card.runId,
      question: card.question,
      questionUnread: card.questionUnread,
      options: brief?.options ?? [],
      settled: card.reason === "settled_too_early",
    });
    const nowMs = yield* Clock.currentTimeMillis;
    const actionId = `ceo-${input.clientActionId}`;
    if (plan.kind === "refused") {
      return { outcome: "stale", reason: plan.reason } satisfies CeoActResult;
    }
    if (plan.kind !== "open") returned.delete(card.threadId);
    if (plan.kind === "skip" || plan.kind === "open") {
      if (plan.kind === "skip") {
        skipped.delete(card.threadId);
        skipped.set(card.threadId, card.briefKey);
      }
      yield* recordOutcome({
        actionId,
        card,
        brief,
        offered: null,
        outcome: { kind: plan.kind === "skip" ? "skipped" : "opened" },
        nowMs,
      });
      yield* rebuildUnlocked();
      return { outcome: "done" } satisfies CeoActResult;
    }
    const action: PendingAction = {
      actionId,
      card,
      brief,
      plan,
      commitsAtMs: nowMs + COMMIT_WINDOW_MS,
      source: input.source ?? "web",
      committing: false,
    };
    pending.set(actionId, action);
    yield* FiberMap.run(
      commits,
      actionId,
      Effect.sleep(COMMIT_WINDOW).pipe(Effect.andThen(commit(actionId))),
    );
    yield* rebuildUnlocked();
    return {
      outcome: "pending",
      actionId,
      commitsAt: iso(action.commitsAtMs),
      summary: pendingSummary(plan),
    } satisfies CeoActResult;
  });

  const act: CeoMode["Service"]["act"] = Effect.fn("CeoMode.act")(function* (input) {
    if (!(yield* ensureEnabled)) return yield* new CeoModeError({ reason: "disabled" });
    yield* Effect.annotateCurrentSpan({
      "ceo_mode.action": input.action.kind,
      "ceo_mode.via": input.via,
    });
    // Under the lock, a retry waits for the first try and gets its answer instead of acting again.
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const known = results.get(input.clientActionId);
        if (known !== undefined) return known;
        if (!enabled) return yield* new CeoModeError({ reason: "disabled" });
        return remember(input.clientActionId, yield* decide(input));
      }),
    );
  });

  const commitFactory = Effect.fn("CeoMode.commitFactory")(function* (actionId: string) {
    const action = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const found = factoryPending.get(actionId);
        if (found === undefined) return undefined;
        // The ask may have been answered and reopened elsewhere meanwhile, keeping its id.
        if (!answerStillFits(found)) {
          factoryPending.delete(actionId);
          noteFactoryStale(yield* Clock.currentTimeMillis, found, "the factory moved on");
          yield* rebuildUnlocked();
          return undefined;
        }
        found.committing = true;
        return found;
      }),
    );
    if (action === undefined) return;
    const answered = yield* factory
      .answerAsk({ askId: action.card.askId, ...action.answer })
      .pipe(Effect.exit);
    if (Exit.isSuccess(answered)) {
      // The answer is in; its event may come later, and the card must not come back meanwhile.
      // Applied under the snapshot lock, so a snapshot read before the answer can't undo it.
      yield* factorySync.withPermits(1)(
        Effect.sync(() => mirrorEvent(mirror, { kind: "ask", ask: answered.value })),
      );
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const day = yield* today;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        factoryPending.delete(actionId);
        const about = factoryNoteAbout(action.card);
        if (Exit.isFailure(answered)) {
          const error = Cause.findErrorOption(answered.cause);
          const reason = Option.isSome(error) ? error.value.reason : null;
          if (reason === "invalid_transition") {
            noteFactoryStale(nowMs, action, "the factory moved on");
          } else if (reason === "disabled") {
            noteFactoryStale(nowMs, action, "the factory is off");
          } else {
            yield* Effect.logWarning("CTO mode could not answer a factory card", {
              actionId,
              cause: answered.cause,
            });
            note(nowMs, about, "failed", `${about.title}: ${action.summary} failed.`, actionId);
          }
        } else {
          streak = extendStreak(streak, nowMs);
          yield* store.addToDay(day, { cardsAnswered: 1, bestStreak: streak.count }, iso(nowMs));
          days = yield* store.days(day);
          yield* publishFleet(nowMs);
          note(nowMs, about, "sent", action.summary, actionId);
        }
        yield* rebuildUnlocked();
      }),
    );
  });

  /** What an action on a factory card does, decided under the line lock against the line as it is. */
  const decideFactory = Effect.fn("CeoMode.decideFactory")(function* (input: CeoFactoryActInput) {
    const card = currentFactory.find((candidate) => candidate.askId === input.askId);
    if (card === undefined || card.cardKey !== input.cardKey) {
      return {
        outcome: "stale",
        reason: "The factory changed this card since it was shown.",
      } satisfies CeoActResult;
    }
    const action = input.action;
    if (action.kind === "skip") {
      factorySkipped.delete(card.askId);
      factorySkipped.set(card.askId, card.cardKey);
      yield* rebuildUnlocked();
      return { outcome: "done" } satisfies CeoActResult;
    }
    let answer: FactoryPendingAction["answer"];
    let summary: string;
    if (action.kind === "option") {
      const option = card.options.find((candidate) => candidate.key === action.key);
      if (option === undefined) {
        return {
          outcome: "stale",
          reason: "That option isn't on this card.",
        } satisfies CeoActResult;
      }
      answer = { optionKey: option.key };
      summary = option.label;
    } else if (!card.acceptsText) {
      return {
        outcome: "stale",
        reason: "This card takes one of its options, not a typed answer.",
      } satisfies CeoActResult;
    } else if (card.kind === "split_approval") {
      // A typed answer to the split is what the lead should redo.
      answer = { optionKey: "redo", text: action.text };
      summary = `Redo the split: ${action.text}`;
    } else {
      answer = { text: action.text };
      summary = `Answered: ${action.text}`;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const actionId = `ceo-${input.clientActionId}`;
    factoryPending.set(actionId, {
      actionId,
      card,
      answer,
      summary,
      commitsAtMs: nowMs + COMMIT_WINDOW_MS,
      committing: false,
    });
    yield* FiberMap.run(
      commits,
      actionId,
      Effect.sleep(COMMIT_WINDOW).pipe(Effect.andThen(commitFactory(actionId))),
    );
    yield* rebuildUnlocked();
    return {
      outcome: "pending",
      actionId,
      commitsAt: iso(nowMs + COMMIT_WINDOW_MS),
      summary,
    } satisfies CeoActResult;
  });

  const factoryAct: CeoMode["Service"]["factoryAct"] = Effect.fn("CeoMode.factoryAct")(
    function* (input) {
      if (!(yield* ensureEnabled)) return yield* new CeoModeError({ reason: "disabled" });
      yield* Effect.annotateCurrentSpan({
        "ceo_mode.action": `factory_${input.action.kind}`,
        "ceo_mode.via": input.via,
      });
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const known = results.get(input.clientActionId);
          if (known !== undefined) return known;
          if (!enabled) return yield* new CeoModeError({ reason: "disabled" });
          return remember(input.clientActionId, yield* decideFactory(input));
        }),
      );
    },
  );

  const undo: CeoMode["Service"]["undo"] = Effect.fn("CeoMode.undo")(function* (input) {
    if (!(yield* ensureEnabled)) return yield* new CeoModeError({ reason: "disabled" });
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const action = pending.get(input.actionId);
        const answer = factoryPending.get(input.actionId);
        if (action?.committing !== false && answer?.committing !== false) {
          return { outcome: "too_late" } satisfies CeoUndoResult;
        }
        yield* FiberMap.remove(commits, input.actionId);
        pending.delete(input.actionId);
        factoryPending.delete(input.actionId);
        const nowMs = yield* Clock.currentTimeMillis;
        if (action !== undefined) {
          note(
            nowMs,
            action.card,
            "undone",
            `Undone: ${pendingSummary(action.plan)}`,
            input.actionId,
          );
        } else if (answer !== undefined) {
          note(
            nowMs,
            factoryNoteAbout(answer.card),
            "undone",
            `Undone: ${answer.summary}`,
            input.actionId,
          );
        }
        yield* rebuildUnlocked();
        return { outcome: "undone" } satisfies CeoUndoResult;
      }),
    );
  });

  return CeoMode.of({ subscribe, act, factoryAct, undo });
});

export const layer = Layer.effect(CeoMode, make);
