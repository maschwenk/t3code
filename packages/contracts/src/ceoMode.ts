import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  FactoryAskId,
  FactoryProjectId,
  FactoryTaskComplexity,
  FactoryTaskId,
  FactoryTaskKind,
} from "./factory.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * CTO mode walks the user through stalled threads one card at a time: the server keeps the line
 * (the stalled threads, in order), writes each card's brief a few cards ahead, and turns a card
 * action into the commands a notification quick reply sends.
 */

/** Why a stalled thread is in the line. */
export const CeoLineReason = Schema.Literals([
  /** An open question or approval waits on the user. */
  "waiting",
  /** Its latest run ended after the user last looked at the thread. */
  "finished",
  /** Still active and not running, and the user has seen its latest run. */
  "idle",
  /** An agent or an auto-settle rule settled it in the last week, with a pull request, question or promise left. */
  "settled_too_early",
]);
export type CeoLineReason = typeof CeoLineReason.Type;

/** What CTO mode does to the thread after a picked option's message, if any, is sent. */
export const CeoOptionThen = Schema.Literals(["keep", "snooze", "settle"]);
export type CeoOptionThen = typeof CeoOptionThen.Type;

export const CEO_OPTION_LABEL_MAX_LENGTH = 48;
export const CEO_OPTION_OUTSIDE_EFFECT_MAX_LENGTH = 240;
export const CEO_BRIEF_MAX_OPTIONS = 4;
/** Why a card whose question CTO mode has not read takes only skip and open. */
export const CEO_QUESTION_UNREAD_REASON =
  "CTO mode can't read what this thread asks yet. Open the thread to answer it.";

// The card JSON calls `after` "then"; in code that name would make every option look like a promise.
export const CeoBriefOption = Schema.Struct({
  /** Button text, starting with a verb. */
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(CEO_OPTION_LABEL_MAX_LENGTH)),
  explanation: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Sent to the thread's agent as the user's message; null when the option needs no work from it. */
  messageToThread: Schema.NullOr(Schema.String),
  after: CeoOptionThen,
  /** With `after: "snooze"`: when the thread wakes. Null snoozes to 8 AM tomorrow. */
  snoozeUntil: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * What picking it makes the agent do outside the thread in the user's name, such as posting a
   * message, closing a pull request, creating a key or spending money. It quotes text to be posted,
   * or says that text isn't visible. Null when the option does nothing outside the thread.
   */
  outsideEffect: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(CEO_OPTION_OUTSIDE_EFFECT_MAX_LENGTH)),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
}).pipe(Schema.encodeKeys({ after: "then" }));
export type CeoBriefOption = typeof CeoBriefOption.Type;

export const CeoLooseEnd = Schema.Struct({
  kind: Schema.Literals([
    "pr",
    "flag",
    "deploy",
    "followup",
    "question",
    "resource",
    "branch",
    "other",
  ]),
  /** One line the user can act on. */
  what: Schema.String,
  /** What the writer checked and what it said. */
  evidence: Schema.String,
  /** The schedule or other thread that already owns it, if any. */
  coveredBy: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type CeoLooseEnd = typeof CeoLooseEnd.Type;

export const CeoBriefVerdict = Schema.Literals([
  "decide",
  "snooze",
  "settle",
  "leave_active",
  "unsettle",
]);
export type CeoBriefVerdict = typeof CeoBriefVerdict.Type;

/**
 * What a brief writer produces for one thread. It decodes the card JSON a writer agent emits as
 * is; extra keys such as `title`, `link` and `mode` are ignored. `headline` and `needs` are about
 * 160 characters, `spokenText` one or two sentences with no links or Markdown.
 */
export const CeoBriefContent = Schema.Struct({
  verdict: CeoBriefVerdict,
  confidence: Schema.Literals(["high", "medium", "low"]),
  /** What the thread set out to do and where it ended, in one sentence. */
  headline: Schema.String,
  /** What it needs from the user, or `nothing`. */
  needs: Schema.String,
  /** The open question the options answer, when the thread asked one. */
  pendingQuestion: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Two to four options, best first. A failed or empty brief still shows the fixed actions. */
  options: Schema.Array(CeoBriefOption).check(Schema.isMaxLength(CEO_BRIEF_MAX_OPTIONS)),
  /** Index into `options` of the writer's pick. */
  recommended: Schema.NullOr(NonNegativeInt),
  /** What the voice says for this card. */
  spokenText: Schema.String,
  /** With verdict `snooze`: when to look again, and why. */
  snoozeUntil: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  wakeReason: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  looseEnds: Schema.Array(CeoLooseEnd).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Sorted, `;`-joined facts the writer checked; equal digests mean nothing it checked changed. */
  factsDigest: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  unverified: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type CeoBriefContent = typeof CeoBriefContent.Type;

/**
 * The card JSON as a writer agent returns it, with `then` and without the label limit, so labels
 * can be clipped before it is decoded with `CeoBriefContent`. The JSON schema made from it marks
 * optional keys nullable, so a field with a default also accepts `null` here, meaning the default.
 */
export const CeoBriefCardJson = Schema.toEncoded(
  CeoBriefContent.mapFields(
    Struct.assign({
      looseEnds: Schema.NullOr(Schema.Array(CeoLooseEnd)).pipe(
        Schema.withDecodingDefault(Effect.succeed(null)),
      ),
      factsDigest: Schema.NullOr(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed(null)),
      ),
      unverified: Schema.NullOr(Schema.Array(Schema.String)).pipe(
        Schema.withDecodingDefault(Effect.succeed(null)),
      ),
    }),
  ),
);
export type CeoBriefCardJson = typeof CeoBriefCardJson.Type;

/** Why a brief is the quick summary instead of the agent's: the agent failed or ran out of time. */
export const CeoBriefFallbackReason = Schema.Literals(["failed", "timed_out"]);
export type CeoBriefFallbackReason = typeof CeoBriefFallbackReason.Type;

/** A brief, with the thread state it was written for, when, and by which writer. */
export const CeoBrief = Schema.Struct({
  ...CeoBriefContent.fields,
  threadId: ThreadId,
  /** The thread state it was written for. A new run, question or settle gives a new key. */
  briefKey: TrimmedNonEmptyString,
  /** The latest run when it was written; null for a thread without one. */
  fromRunId: Schema.NullOr(RunId),
  writtenAt: IsoDateTime,
  refreshId: Schema.optionalKey(TrimmedNonEmptyString),
  writer: Schema.Struct({
    /** `summary` is the built-in writer that reuses the completion summary and next-step pills. */
    kind: TrimmedNonEmptyString,
    modelSelection: Schema.NullOr(ModelSelection),
    durationMs: NonNegativeInt,
    /** Set when the agent writer failed or ran out of time and this brief is the quick summary. */
    fallback: Schema.optionalKey(Schema.Struct({ reason: CeoBriefFallbackReason })),
  }),
});
export type CeoBrief = typeof CeoBrief.Type;

/** The open question or approval of a waiting thread, read from the thread itself. */
export const CeoPendingQuestion = Schema.Struct({
  requestId: RuntimeRequestId,
  kind: Schema.Literals(["question", "approval"]),
  /** The question, or what the agent wants approved. */
  text: Schema.String,
  /** Set when one single-choice question can be answered from the card. */
  questionId: Schema.NullOr(Schema.String),
  /** One answered part is insufficient to retire a whole request. */
  multipleQuestions: Schema.optionalKey(Schema.Boolean),
  /** That question's choices; a `choice` action answers with one directly. */
  choices: Schema.Array(Schema.Struct({ label: Schema.String })),
  /** A typed or spoken reply, or an option's message, answers the question itself. */
  acceptsTypedAnswer: Schema.Boolean,
  /**
   * Where the user can answer it: on the card (a choice or a typed answer), with their next
   * message, or only in the thread (approvals, questions with several parts). A question can be
   * snoozed but an approval cannot; only one answered by message can be settled unanswered.
   */
  answeredBy: Schema.Literals(["card", "message", "thread"]),
});
export type CeoPendingQuestion = typeof CeoPendingQuestion.Type;

/** A card's brief. `queued` until its write starts: past the read-ahead depth, or waiting for a writer. */
export const CeoBriefState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("queued") }),
  Schema.Struct({ status: Schema.Literal("writing"), startedAt: IsoDateTime }),
  Schema.Struct({ status: Schema.Literal("ready"), brief: CeoBrief }),
  Schema.Struct({ status: Schema.Literal("failed"), message: Schema.String, at: IsoDateTime }),
]);
export type CeoBriefState = typeof CeoBriefState.Type;

/** One stalled thread as CTO mode shows it. */
export const CeoCard = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  reason: CeoLineReason,
  /** When it stalled: the question was asked, the run ended, or it was settled. */
  since: IsoDateTime,
  /** The run the card is about. Actions are refused once a newer run starts. */
  runId: Schema.NullOr(RunId),
  /** The thread state the card shows. Actions pass it back, so one on a changed thread is refused. */
  briefKey: TrimmedNonEmptyString,
  /** Skipped this session: it waits at the back of the line until the thread changes. */
  skipped: Schema.Boolean,
  question: Schema.NullOr(CeoPendingQuestion),
  /**
   * The thread waits on a question or approval CTO mode has not read yet, or cannot read. Until it
   * can, the card takes only skip and open; the rest is refused with `CEO_QUESTION_UNREAD_REASON`.
   */
  questionUnread: Schema.Boolean,
  brief: CeoBriefState,
});
export type CeoCard = typeof CeoCard.Type;

/** The factory asks that reach CTO mode: every ask to the user. */
export const CeoFactoryCardKind = Schema.Literals([
  "split_approval",
  "decision",
  "approval",
  "failed_proof",
  "merge",
]);
export type CeoFactoryCardKind = typeof CeoFactoryCardKind.Type;

export const CeoFactoryOption = Schema.Struct({
  key: TrimmedNonEmptyString,
  label: Schema.String,
  /** What picking it makes an agent do outside T3 in the user's name; null for nothing. */
  outsideEffect: Schema.NullOr(Schema.String),
});
export type CeoFactoryOption = typeof CeoFactoryOption.Type;

/** One proposed task on a split approval. */
export const CeoFactoryTaskLine = Schema.Struct({
  title: Schema.String,
  kind: FactoryTaskKind,
  complexity: FactoryTaskComplexity,
  /** The worker model the routing rule picked; null when none is set up. */
  model: Schema.NullOr(Schema.String),
});
export type CeoFactoryTaskLine = typeof CeoFactoryTaskLine.Type;

/**
 * An open agent-factory ask to the user, as CTO mode shows it. The factory writes its text, so it
 * has no brief. Answers go through `ceo.factoryAct` and wait out the same undo window.
 */
export const CeoFactoryCard = Schema.Struct({
  askId: FactoryAskId,
  kind: CeoFactoryCardKind,
  /** The ask as it was shown. Actions pass it back, so one on a changed ask is refused. */
  cardKey: TrimmedNonEmptyString,
  factoryProjectId: FactoryProjectId,
  projectTitle: Schema.String,
  /** The T3 project the factory works in. */
  projectId: ProjectId,
  /** The factory project's lead thread, which Open shows. */
  leadThreadId: ThreadId,
  /** False while that thread has not started, so there is nothing to open. */
  leadStarted: Schema.optionalKey(Schema.Boolean),
  taskId: Schema.NullOr(FactoryTaskId),
  taskTitle: Schema.NullOr(Schema.String),
  /** The ask, one line. */
  title: Schema.String,
  /** Markdown context; an approval names its exact target here. */
  body: Schema.String,
  /** The task's pull request, when it has one. */
  pullRequestUrl: Schema.NullOr(Schema.String),
  options: Schema.Array(CeoFactoryOption),
  /** Key of the option the asker recommends. */
  recommended: Schema.NullOr(Schema.String),
  /** A typed or spoken answer is taken: a decision's own answer, or what to redo in a split. */
  acceptsText: Schema.Boolean,
  /** The proposed tasks, on a split approval; empty otherwise. */
  tasks: Schema.Array(CeoFactoryTaskLine),
  since: IsoDateTime,
  /** Skipped this session: it waits at the back of the line until the ask changes. */
  skipped: Schema.Boolean,
  /** Its place in the whole line, thread cards included; 0 is the front. */
  position: NonNegativeInt,
});
export type CeoFactoryCard = typeof CeoFactoryCard.Type;

/** An action inside its undo window. Every client shows it until it commits or is undone. */
export const CeoPendingAction = Schema.Struct({
  actionId: TrimmedNonEmptyString,
  /** For a factory card, its project's lead thread. */
  threadId: ThreadId,
  /** Set when the action answers a factory card. */
  askId: Schema.optionalKey(FactoryAskId),
  title: Schema.String,
  /** A few words for the undo toast and the voice, such as "Sent: Merge the fix". */
  summary: Schema.String,
  commitsAt: IsoDateTime,
});
export type CeoPendingAction = typeof CeoPendingAction.Type;

/** A one-line note about the line, kept for a few minutes. */
export const CeoNote = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** Correlate commit and undo results across devices, even for repeated picks on one thread. */
  actionId: Schema.optionalKey(TrimmedNonEmptyString),
  at: IsoDateTime,
  /** For a factory card, its project's lead thread. */
  threadId: ThreadId,
  askId: Schema.optionalKey(FactoryAskId),
  title: Schema.String,
  kind: Schema.Literals([
    /** The thread started running on its own, such as a scheduled wake, and left the line. */
    "started_running",
    /** An action committed. */
    "sent",
    /** The thread moved on before the action committed, so nothing was done. */
    "stale",
    "failed",
    "undone",
  ]),
  text: Schema.String,
});
export type CeoNote = typeof CeoNote.Type;

export const CeoLine = Schema.Struct({
  asOf: IsoDateTime,
  /** Thread cards in order. Factory cards slot in between them; `ceoLineCards` gives the whole line. */
  cards: Schema.Array(CeoCard),
  /** Agent-factory asks to the user, each at its `position`. Absent from servers without them. */
  factory: Schema.optionalKey(Schema.Array(CeoFactoryCard)),
  /** Cards in the line, factory cards included: the "7 to go" of the header. */
  toGo: NonNegativeInt,
  checking: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Threads working now, the "18 working" of the header. */
  working: NonNegativeInt,
  pending: Schema.Array(CeoPendingAction),
  notes: Schema.Array(CeoNote),
});
export type CeoLine = typeof CeoLine.Type;

/** Any card in the line. */
export type CeoAnyCard = CeoCard | CeoFactoryCard;

export const isCeoFactoryCard = (card: CeoAnyCard): card is CeoFactoryCard => "askId" in card;

/** Whether Open has a thread to show: a factory card's lead may not have started yet. */
export const ceoCardOpens = (card: CeoAnyCard): boolean =>
  !isCeoFactoryCard(card) || card.leadStarted !== false;

/** What identifies a card across lines: its thread, or its factory ask. */
export const ceoCardId = (card: CeoAnyCard): string =>
  isCeoFactoryCard(card) ? card.askId : card.threadId;

/** The whole line in order: the thread cards with each factory card at its position. */
export function ceoLineCards(line: Pick<CeoLine, "cards" | "factory">): ReadonlyArray<CeoAnyCard> {
  const factory = line.factory ?? [];
  if (factory.length === 0) return line.cards;
  const merged: Array<CeoAnyCard> = [...line.cards];
  for (const card of [...factory].sort((a, b) => a.position - b.position)) {
    merged.splice(Math.min(card.position, merged.length), 0, card);
  }
  return merged;
}

export const CeoFleetThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  /** When its current work started; null when unknown. */
  startedAt: Schema.NullOr(IsoDateTime),
});
export type CeoFleetThread = typeof CeoFleetThread.Type;

/** Burn pace of one plan window: how much of it the user is on track to use before it resets. */
export const CeoPlanBurn = Schema.Struct({
  id: TrimmedNonEmptyString,
  /** The provider driver whose accounts share the window, such as `claudeAgent` or `codex`. */
  driver: TrimmedNonEmptyString,
  label: Schema.String,
  windowKind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  accounts: PositiveInt,
  usedPercent: Schema.Number,
  /** How much of the window has passed, 0 to 100; null without a reset clock. */
  elapsedPercent: Schema.NullOr(Schema.Number),
  /** Where use lands at the reset if it continues at the window's average rate so far. */
  projectedPercent: Schema.NullOr(Schema.Number),
  /** `under` means allowance will be left unused at the reset. */
  pace: Schema.NullOr(Schema.Literals(["ahead", "on", "under"])),
  resetsAt: Schema.NullOr(IsoDateTime),
});
export type CeoPlanBurn = typeof CeoPlanBurn.Type;

export const CeoDay = Schema.Struct({
  /** Local date on the server, YYYY-MM-DD. */
  day: Schema.String,
  /** Most threads working at once. */
  peakWorking: NonNegativeInt,
  /** Working time summed over every thread. */
  workingHours: Schema.Number,
  cardsAnswered: NonNegativeInt,
  bestStreak: NonNegativeInt,
});
export type CeoDay = typeof CeoDay.Type;

export const CeoRecord = Schema.Struct({ value: Schema.Number, day: Schema.String });
export type CeoRecord = typeof CeoRecord.Type;

export const CeoFleetStats = Schema.Struct({
  asOf: IsoDateTime,
  /** The fleet: every top-level thread working now. */
  working: Schema.Array(CeoFleetThread),
  /**
   * Input (cache reads included) and output tokens per minute over the window. Turns report their
   * tokens when they end, so each turn's count is spread over the time it ran.
   */
  tokensPerMinute: Schema.Number,
  tokenWindowMinutes: PositiveInt,
  /** Counting started here; until a whole window has passed the rate reads low. */
  tokensCountedSince: IsoDateTime,
  plans: Schema.Array(CeoPlanBurn),
  /** Answers in a row, each within a minute of the one before. */
  streak: NonNegativeInt,
  today: CeoDay,
  /** Best day so far for each daily number, today included. */
  records: Schema.Struct({
    peakWorking: Schema.NullOr(CeoRecord),
    workingHours: Schema.NullOr(CeoRecord),
    bestStreak: Schema.NullOr(CeoRecord),
  }),
});
export type CeoFleetStats = typeof CeoFleetStats.Type;

export const CeoSubscribeInput = Schema.Struct({});
export type CeoSubscribeInput = typeof CeoSubscribeInput.Type;

/** The line and the fleet arrive as separate items, each whole, only when it changed. */
export const CeoStreamItem = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("line"), line: CeoLine }),
  Schema.Struct({ kind: Schema.Literal("fleet"), fleet: CeoFleetStats }),
]);
export type CeoStreamItem = typeof CeoStreamItem.Type;

/**
 * Snooze the thread once the message has been sent, as an option with `after: "snooze"` does.
 * Without `until`, to 8 AM tomorrow on the server. One spoken request can then send and snooze:
 * a second action on the same card is refused while the first is pending.
 */
export const CeoSnoozeAfter = Schema.Struct({ until: Schema.optional(IsoDateTime) });
export type CeoSnoozeAfter = typeof CeoSnoozeAfter.Type;

export const CeoCardAction = Schema.Union([
  /** Read-only request to check the current card again. */
  Schema.Struct({
    kind: Schema.Literal("refresh"),
    question: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
  }),
  /** Pick brief option `index`. */
  Schema.Struct({
    kind: Schema.Literal("option"),
    index: NonNegativeInt,
    snoozeAfter: Schema.optional(CeoSnoozeAfter),
  }),
  /** Answer the pending question with its choice `index`. */
  Schema.Struct({ kind: Schema.Literal("choice"), index: NonNegativeInt }),
  /** A typed or spoken reply: it answers an open question, or is sent as a message. */
  Schema.Struct({
    kind: Schema.Literal("reply"),
    text: TrimmedNonEmptyString,
    snoozeAfter: Schema.optional(CeoSnoozeAfter),
  }),
  Schema.Struct({ kind: Schema.Literal("settle") }),
  /** Without `until`, snoozes to 8 AM tomorrow on the server. */
  Schema.Struct({ kind: Schema.Literal("snooze"), until: Schema.optional(IsoDateTime) }),
  /** Back of the line, until the thread changes. */
  Schema.Struct({ kind: Schema.Literal("skip") }),
  /** The user opened the thread from the card; recorded, nothing is sent. */
  Schema.Struct({ kind: Schema.Literal("open") }),
]);
export type CeoCardAction = typeof CeoCardAction.Type;

export const CeoActInput = Schema.Struct({
  threadId: ThreadId,
  /** The `briefKey` of the card the user acted on. */
  briefKey: TrimmedNonEmptyString,
  action: CeoCardAction,
  /** How the user chose. */
  via: Schema.Literals(["tap", "key", "swipe", "voice", "typed"]),
  /** The client acting, recorded on the commands it sends. Absent reads `web`. */
  source: Schema.optional(Schema.Literals(["web", "mobile"])),
  /** Chosen by the client; a retried request with the same id acts once. */
  clientActionId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type CeoActInput = typeof CeoActInput.Type;

export const CeoActResult = Schema.Union([
  /** Held for the undo window, then committed. */
  Schema.Struct({
    outcome: Schema.Literal("pending"),
    actionId: TrimmedNonEmptyString,
    commitsAt: IsoDateTime,
    summary: Schema.String,
  }),
  /** Skip, open and starting a refresh change nothing in the thread. */
  Schema.Struct({ outcome: Schema.Literal("done") }),
  /** The card no longer matches the thread, or the action does not apply to it. */
  Schema.Struct({ outcome: Schema.Literal("stale"), reason: Schema.String }),
]);
export type CeoActResult = typeof CeoActResult.Type;

export const CeoFactoryAction = Schema.Union([
  /** Pick the option with this key. */
  Schema.Struct({ kind: Schema.Literal("option"), key: TrimmedNonEmptyString }),
  /** A typed or spoken answer, on a card that takes one. */
  Schema.Struct({
    kind: Schema.Literal("reply"),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
  }),
  /** Back of the line, until the ask changes. */
  Schema.Struct({ kind: Schema.Literal("skip") }),
]);
export type CeoFactoryAction = typeof CeoFactoryAction.Type;

/**
 * A card action on a factory card as the factory call it is: an option by its key, a typed answer
 * where the card takes one, or a skip. Null for what a factory card doesn't take.
 */
export function ceoFactoryActionOf(
  card: CeoFactoryCard,
  action: CeoCardAction,
): CeoFactoryAction | null {
  switch (action.kind) {
    case "option": {
      const option = card.options[action.index];
      return option === undefined ? null : { kind: "option", key: option.key };
    }
    case "reply":
      return card.acceptsText ? { kind: "reply", text: action.text } : null;
    case "skip":
      return { kind: "skip" };
    default:
      return null;
  }
}

export const CeoFactoryActInput = Schema.Struct({
  askId: FactoryAskId,
  /** The `cardKey` of the card the user acted on. */
  cardKey: TrimmedNonEmptyString,
  action: CeoFactoryAction,
  via: CeoActInput.fields.via,
  source: CeoActInput.fields.source,
  clientActionId: CeoActInput.fields.clientActionId,
});
export type CeoFactoryActInput = typeof CeoFactoryActInput.Type;

export const CeoUndoInput = Schema.Struct({ actionId: TrimmedNonEmptyString });
export type CeoUndoInput = typeof CeoUndoInput.Type;

export const CeoUndoResult = Schema.Struct({
  outcome: Schema.Literals(["undone", "too_late"]),
});
export type CeoUndoResult = typeof CeoUndoResult.Type;

export class CeoModeError extends Schema.TaggedError<CeoModeError>()("CeoModeError", {
  reason: Schema.Literals(["disabled", "unavailable"]),
}) {
  override get message(): string {
    return this.reason === "disabled"
      ? "CTO mode is off on this machine. Turn it on in Settings, Labs."
      : "CTO mode could not read the threads on this machine.";
  }
}
