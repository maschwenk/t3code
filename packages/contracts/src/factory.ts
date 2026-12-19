import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

/**
 * The agent factory turns a design document into a project: a lead thread splits it into tasks,
 * worker threads do them, a reviewer from another model family checks each result, and approved
 * work is merged and proved. The user sees only the asks the lead cannot settle.
 */

export const FactoryProjectId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryProjectId"));
export type FactoryProjectId = typeof FactoryProjectId.Type;
export const FactoryTaskId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryTaskId"));
export type FactoryTaskId = typeof FactoryTaskId.Type;
export const FactoryAttemptId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryAttemptId"));
export type FactoryAttemptId = typeof FactoryAttemptId.Type;
export const FactoryVerdictId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryVerdictId"));
export type FactoryVerdictId = typeof FactoryVerdictId.Type;
export const FactoryAskId = TrimmedNonEmptyString.pipe(Schema.brand("FactoryAskId"));
export type FactoryAskId = typeof FactoryAskId.Type;
export const FrictionReportId = TrimmedNonEmptyString.pipe(Schema.brand("FrictionReportId"));
export type FrictionReportId = typeof FrictionReportId.Type;

export const FactoryProjectState = Schema.Literals([
  "splitting",
  "awaiting_split_approval",
  "running",
  "paused",
  "done",
  "cancelled",
]);
export type FactoryProjectState = typeof FactoryProjectState.Type;

/** Who may move a project between states is up to the caller; this is only what may follow what. */
export const FACTORY_PROJECT_TRANSITIONS: Readonly<
  Record<FactoryProjectState, ReadonlyArray<FactoryProjectState>>
> = {
  splitting: ["awaiting_split_approval", "cancelled"],
  awaiting_split_approval: ["running", "splitting", "cancelled"],
  running: ["paused", "done", "cancelled"],
  paused: ["running", "cancelled"],
  // Finished stays finished: the engine would finish it again at once. New work is a new project.
  done: [],
  // Reopening returns to `splitting` before the split was approved, else to `running`.
  cancelled: ["splitting", "running"],
};

export const canTransitionFactoryProject = (
  from: FactoryProjectState,
  to: FactoryProjectState,
): boolean => FACTORY_PROJECT_TRANSITIONS[from].includes(to);

export const FactoryTaskState = Schema.Literals([
  "proposed",
  "queued",
  "working",
  /** A pull request is submitted; review starts once its required checks are green. */
  "awaiting_checks",
  "in_review",
  /** A reviewer could not verify the work; the lead starts a fresh review or asks the user. */
  "review_inconclusive",
  "changes_requested",
  "approved",
  "awaiting_merge",
  "merging",
  "proving",
  "done",
  "needs_you",
  "failed",
  "cancelled",
]);
export type FactoryTaskState = typeof FactoryTaskState.Type;

const FACTORY_TASK_TERMINAL_STATES: ReadonlyArray<FactoryTaskState> = [
  "done",
  "failed",
  "cancelled",
];

/**
 * What may follow each task state; `needs_you` is in `canTransitionFactoryTask`. Back to `working`
 * returns the work to its worker with `stateReason` (red checks, conflict, failed merge or proof).
 * `done` from `in_review` or `approved` needs a report result; merging needs a pull request.
 */
export const FACTORY_TASK_TRANSITIONS: Readonly<
  Record<FactoryTaskState, ReadonlyArray<FactoryTaskState>>
> = {
  proposed: ["queued", "cancelled"],
  queued: ["working", "needs_you", "cancelled"],
  working: ["awaiting_checks", "in_review", "queued", "needs_you", "failed", "cancelled"],
  awaiting_checks: ["in_review", "working", "needs_you", "failed", "cancelled"],
  in_review: [
    "approved",
    "changes_requested",
    "review_inconclusive",
    "done",
    "needs_you",
    "failed",
    "cancelled",
  ],
  review_inconclusive: ["in_review", "proving", "working", "needs_you", "failed", "cancelled"],
  changes_requested: ["working", "queued", "needs_you", "failed", "cancelled"],
  approved: ["merging", "awaiting_merge", "done", "working", "needs_you", "failed", "cancelled"],
  awaiting_merge: ["merging", "working", "needs_you", "failed", "cancelled"],
  merging: ["proving", "working", "needs_you", "failed", "cancelled"],
  proving: ["done", "working", "review_inconclusive", "needs_you", "failed", "cancelled"],
  done: [],
  needs_you: [],
  failed: ["queued"],
  cancelled: ["queued"],
};

export const isFactoryTaskTerminal = (state: FactoryTaskState): boolean =>
  FACTORY_TASK_TERMINAL_STATES.includes(state);

/** `resumeState` is the state a `needs_you` task was entered from; ignored for other states. */
export const canTransitionFactoryTask = (
  from: FactoryTaskState,
  to: FactoryTaskState,
  resumeState: FactoryTaskState | null,
): boolean => {
  if (from === "needs_you") {
    if (resumeState === null || resumeState === "needs_you" || to === "needs_you") return false;
    return to === resumeState || FACTORY_TASK_TRANSITIONS[resumeState].includes(to);
  }
  return FACTORY_TASK_TRANSITIONS[from].includes(to);
};

export const FactoryMergeMode = Schema.Literals(["full_send", "full_stop"]);
export type FactoryMergeMode = typeof FactoryMergeMode.Type;

export const FactoryTaskKind = Schema.Literals(["bug_fix", "feature", "perf", "refactor", "other"]);
export type FactoryTaskKind = typeof FactoryTaskKind.Type;

export const FactoryTaskComplexity = Schema.Literals(["normal", "complex"]);
export type FactoryTaskComplexity = typeof FactoryTaskComplexity.Type;

export const FactoryRole = Schema.Literals(["lead", "worker", "reviewer"]);
export type FactoryRole = typeof FactoryRole.Type;

/** Read from a model id's prefix (`claude-`, `gemini-`, `gpt-`, `deepseek-`); anything else is `other`. */
export const ModelFamily = Schema.Literals(["claude", "gemini", "gpt", "deepseek", "other"]);
export type ModelFamily = typeof ModelFamily.Type;

const MODEL_FAMILY_PATTERN = /(?:^|[./])(claude|gemini|gpt|deepseek)-/;

/** The family a model id belongs to, read from its prefix; a provider prefix such as `openai/` is skipped. */
export const modelFamily = (model: string): ModelFamily => {
  const match = MODEL_FAMILY_PATTERN.exec(model.toLowerCase());
  return (match?.[1] as ModelFamily | undefined) ?? "other";
};

/**
 * Whether the factory started this thread: it names every lead, worker and reviewer after its
 * project or task id. The factory raises its own cards for them, so alerts and CTO mode leave them
 * out unless they wait on a prompt only the user can answer.
 */
export const isFactoryThreadId = (threadId: string): boolean =>
  threadId.startsWith("factory-project:") || threadId.startsWith("factory-task:");

/** A design document: a URL, or a file path on the server's machine. */
export const FactoryDocument = Schema.Struct({
  kind: Schema.Literals(["url", "file"]),
  location: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
});
export type FactoryDocument = typeof FactoryDocument.Type;

/** What a worker submits: a pull request, or for an investigation (`other`) task a report. */
export const FactoryResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pull_request"),
    pullRequestUrl: Schema.String,
    headSha: Schema.String,
    /** What the worker changed and what it proved. */
    summary: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("report"),
    /** The report itself. */
    summary: Schema.String,
    /** Where the full report was written, on the server's machine. */
    filePath: Schema.String,
  }),
]);
export type FactoryResult = typeof FactoryResult.Type;

export const FactoryProject = Schema.Struct({
  id: FactoryProjectId,
  title: TrimmedNonEmptyString,
  document: FactoryDocument,
  /** The T3 project whose repository the work lands in. */
  projectId: ProjectId,
  state: FactoryProjectState,
  /** Chosen on the split approval; `full_send` until then. */
  mergeMode: FactoryMergeMode,
  leadThreadId: Schema.NullOr(ThreadId),
  /**
   * When the lead's thread started. Null while it has not (no planner model, or its start failed),
   * so nothing links to a thread that does not exist yet. Older rows have none and had started.
   */
  leadStartedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  splitApprovedAt: Schema.NullOr(IsoDateTime),
  /** The lead's summary of its latest split, shown above the tasks on the split approval. */
  splitSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type FactoryProject = typeof FactoryProject.Type;

export const FactoryTask = Schema.Struct({
  id: FactoryTaskId,
  projectId: FactoryProjectId,
  /** The lead's short name for it, unique in the project; `dependsOn` names other tasks by key. */
  key: TrimmedNonEmptyString,
  /** Its place in the lead's split. */
  ordinal: NonNegativeInt,
  title: TrimmedNonEmptyString,
  kind: FactoryTaskKind,
  complexity: FactoryTaskComplexity,
  /** The lead's brief for the worker, in Markdown. */
  brief: Schema.String,
  /** Keys of tasks that must be done before this one starts. */
  dependsOn: Schema.Array(TrimmedNonEmptyString),
  state: FactoryTaskState,
  /** While `needs_you`: the state it was entered from. Null otherwise. */
  resumeState: Schema.NullOr(FactoryTaskState),
  /** The worker model its next or current attempt uses, as the routing rules picked it. */
  modelRoute: Schema.NullOr(ModelSelection),
  workerThreadId: Schema.NullOr(ThreadId),
  /** The reviewer or proof checker at work now; cleared when its verdict is recorded. */
  reviewerThreadId: Schema.NullOr(ThreadId),
  reviewerModel: Schema.NullOr(ModelSelection),
  /** The latest submitted result. */
  result: Schema.NullOr(FactoryResult),
  /** Worker threads started on it. */
  attempts: NonNegativeInt,
  /** Reviews that asked for changes, over every attempt. */
  rejections: NonNegativeInt,
  lastProgress: Schema.NullOr(Schema.Struct({ text: Schema.String, at: IsoDateTime })),
  /** Why it last changed state, when someone said: a failing check, a conflict, a lead's note. */
  stateReason: Schema.NullOr(Schema.String),
  /**
   * A proposal a later split replaced. It stays cancelled as history: it never reopens, and its
   * key is free for reuse. Boards hide it.
   */
  superseded: Schema.optionalKey(Schema.Boolean),
  /** Added by the lead while the project ran, without a split approval; `addedReason` says why. */
  addedAfterSplit: Schema.optionalKey(Schema.Boolean),
  addedReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The merge commit, recorded when the task moved to `proving` (`Factory.recordMerge`). */
  mergeSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** While `review_inconclusive`: the stage to retry, set from the state it came from. */
  inconclusiveStage: Schema.optionalKey(Schema.NullOr(Schema.Literals(["review", "proof"]))),
  stateChangedAt: IsoDateTime,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type FactoryTask = typeof FactoryTask.Type;

export const FactoryAttempt = Schema.Struct({
  id: FactoryAttemptId,
  taskId: FactoryTaskId,
  number: PositiveInt,
  workerThreadId: Schema.NullOr(ThreadId),
  workerModel: Schema.NullOr(ModelSelection),
  startedAt: IsoDateTime,
  /** Set when a newer attempt starts or the task ends. */
  endedAt: Schema.NullOr(IsoDateTime),
  /** Its latest submission; a resubmit after red checks or review replaces it. */
  result: Schema.NullOr(FactoryResult),
  submittedAt: Schema.NullOr(IsoDateTime),
});
export type FactoryAttempt = typeof FactoryAttempt.Type;

/** `inconclusive`: the reviewer could not verify the work either way. */
export const FactoryVerdictValue = Schema.Literals([
  "approve",
  "changes_requested",
  "inconclusive",
]);
export type FactoryVerdictValue = typeof FactoryVerdictValue.Type;

export const FactoryVerdict = Schema.Struct({
  id: FactoryVerdictId,
  taskId: FactoryTaskId,
  attemptId: Schema.NullOr(FactoryAttemptId),
  /** `review` checks a submitted result; `proof` checks the after-merge proof. */
  stage: Schema.Literals(["review", "proof"]),
  verdict: FactoryVerdictValue,
  reasons: Schema.String,
  reviewerThreadId: Schema.NullOr(ThreadId),
  reviewerModel: Schema.NullOr(ModelSelection),
  recordedAt: IsoDateTime,
});
export type FactoryVerdict = typeof FactoryVerdict.Type;

/**
 * A question for the lead (`question`, from a worker) or for the user (every other kind). Only
 * asks to the user reach CTO mode; a lead escalating a worker's question readdresses it.
 */
export const FactoryAskKind = Schema.Literals([
  "question",
  "split_approval",
  "decision",
  "approval",
  "failed_proof",
  "merge",
]);
export type FactoryAskKind = typeof FactoryAskKind.Type;

export const FactoryAskOption = Schema.Struct({
  /** Stable id of the choice. Clients translate fixed kinds' labels by key. */
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
});
export type FactoryAskOption = typeof FactoryAskOption.Type;

/** Option keys of the kinds whose choices are fixed. */
export const FACTORY_FIXED_ASK_OPTIONS = {
  split_approval: ["start", "start_full_stop", "redo", "cancel"],
  merge: ["merge", "hold"],
  failed_proof: ["retry", "revert", "investigate", "stop"],
  approval: ["approve", "deny"],
} as const satisfies Partial<Record<FactoryAskKind, ReadonlyArray<string>>>;

export const FactoryAskAnswer = Schema.Struct({
  optionKey: Schema.NullOr(TrimmedNonEmptyString),
  text: Schema.NullOr(Schema.String),
  by: Schema.Literals(["lead", "user"]),
  at: IsoDateTime,
});
export type FactoryAskAnswer = typeof FactoryAskAnswer.Type;

export const FactoryAsk = Schema.Struct({
  id: FactoryAskId,
  projectId: FactoryProjectId,
  taskId: Schema.NullOr(FactoryTaskId),
  addressedTo: Schema.Literals(["lead", "user"]),
  kind: FactoryAskKind,
  /** One line. */
  title: Schema.String,
  /** Markdown context. An approval names its exact target here. */
  body: Schema.String,
  options: Schema.Array(FactoryAskOption),
  /** The asker's pick, by option key. */
  recommended: Schema.NullOr(Schema.String),
  askedBy: Schema.Struct({
    role: Schema.Literals(["lead", "worker", "reviewer", "server"]),
    threadId: Schema.NullOr(ThreadId),
  }),
  status: Schema.Literals(["open", "answered", "withdrawn"]),
  answer: Schema.NullOr(FactoryAskAnswer),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type FactoryAsk = typeof FactoryAsk.Type;

export const FrictionCategory = Schema.Literals([
  "tool",
  "instructions",
  "environment",
  "access",
  "waiting",
  "other",
]);
export type FrictionCategory = typeof FrictionCategory.Type;

const FRICTION_DESCRIPTION_MAX_LENGTH = 600;

export const FrictionReport = Schema.Struct({
  id: FrictionReportId,
  threadId: Schema.NullOr(ThreadId),
  factoryProjectId: Schema.NullOr(FactoryProjectId),
  factoryTaskId: Schema.NullOr(FactoryTaskId),
  /** The reporting thread's model id, when known. */
  model: Schema.NullOr(Schema.String),
  category: Schema.NullOr(FrictionCategory),
  description: Schema.String,
  reportedAt: IsoDateTime,
});
export type FrictionReport = typeof FrictionReport.Type;

/** Every factory change, as the server records it. Clients and the scheduler read the same items. */
export const FactoryEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), project: FactoryProject }),
  Schema.Struct({ kind: Schema.Literal("task"), task: FactoryTask }),
  Schema.Struct({ kind: Schema.Literal("attempt"), attempt: FactoryAttempt }),
  Schema.Struct({ kind: Schema.Literal("verdict"), verdict: FactoryVerdict }),
  Schema.Struct({ kind: Schema.Literal("ask"), ask: FactoryAsk }),
  Schema.Struct({ kind: Schema.Literal("friction"), report: FrictionReport }),
]);
export type FactoryEvent = typeof FactoryEvent.Type;

/**
 * What a client starts from: projects not finished, plus those that finished in the last week,
 * with their tasks and asks, and the latest friction reports. Attempts and verdicts come with
 * `factory.getTask`.
 */
export const FactorySnapshot = Schema.Struct({
  asOf: IsoDateTime,
  projects: Schema.Array(FactoryProject),
  tasks: Schema.Array(FactoryTask),
  asks: Schema.Array(FactoryAsk),
  friction: Schema.Array(FrictionReport),
});
export type FactorySnapshot = typeof FactorySnapshot.Type;

export const FactorySubscribeInput = Schema.Struct({});
export type FactorySubscribeInput = typeof FactorySubscribeInput.Type;

/** The snapshot first, then each change as it is recorded. */
export const FactoryStreamItem = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("snapshot"), snapshot: FactorySnapshot }),
  ...FactoryEvent.members,
]);
export type FactoryStreamItem = typeof FactoryStreamItem.Type;

export const FactoryCreateProjectInput = Schema.Struct({
  /** Defaults to the document's name. */
  title: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  document: FactoryDocument,
  projectId: ProjectId,
});
export type FactoryCreateProjectInput = typeof FactoryCreateProjectInput.Type;

export const FactoryProjectAction = Schema.Literals(["pause", "resume", "cancel", "reopen"]);
export type FactoryProjectAction = typeof FactoryProjectAction.Type;

export const FactorySetProjectStateInput = Schema.Struct({
  projectId: FactoryProjectId,
  action: FactoryProjectAction,
});
export type FactorySetProjectStateInput = typeof FactorySetProjectStateInput.Type;

/** What the user can do to one task from a client. */
export const FactoryTaskAction = Schema.Literals(["cancel", "reopen"]);
export type FactoryTaskAction = typeof FactoryTaskAction.Type;

export const FactorySetTaskStateInput = Schema.Struct({
  taskId: FactoryTaskId,
  action: FactoryTaskAction,
});
export type FactorySetTaskStateInput = typeof FactorySetTaskStateInput.Type;

export const FactoryAnswerAskInput = Schema.Struct({
  askId: FactoryAskId,
  /** A fixed or offered option; with neither key nor text the ask is refused. */
  optionKey: Schema.optionalKey(TrimmedNonEmptyString),
  text: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4000))),
});
export type FactoryAnswerAskInput = typeof FactoryAnswerAskInput.Type;

export const FactoryReopenAskInput = Schema.Struct({ askId: FactoryAskId });
export type FactoryReopenAskInput = typeof FactoryReopenAskInput.Type;

export const FactoryGetTaskInput = Schema.Struct({ taskId: FactoryTaskId });
export type FactoryGetTaskInput = typeof FactoryGetTaskInput.Type;

export const FactoryTaskDetail = Schema.Struct({
  task: FactoryTask,
  attempts: Schema.Array(FactoryAttempt),
  verdicts: Schema.Array(FactoryVerdict),
  asks: Schema.Array(FactoryAsk),
});
export type FactoryTaskDetail = typeof FactoryTaskDetail.Type;

export const FrictionListInput = Schema.Struct({
  since: IsoDateTime,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type FrictionListInput = typeof FrictionListInput.Type;

export const FrictionListResult = Schema.Struct({ reports: Schema.Array(FrictionReport) });
export type FrictionListResult = typeof FrictionListResult.Type;

const FACTORY_ERROR_MESSAGES = {
  disabled: "The agent factory is off on this machine. Turn it on in Settings, Labs.",
  not_found: "That factory project, task or ask no longer exists.",
  invalid_transition: "That change does not fit the task or project's current state.",
  not_your_role: "This thread does not hold the factory role that change needs.",
  invalid_request: "The factory could not use that request.",
  storage: "The factory could not read or save its state.",
} as const;

export class FactoryError extends Schema.TaggedError<FactoryError>()("FactoryError", {
  reason: Schema.Literals(
    Object.keys(FACTORY_ERROR_MESSAGES) as Array<keyof typeof FACTORY_ERROR_MESSAGES>,
  ),
  /** Specifics, such as the states involved. */
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    const base = FACTORY_ERROR_MESSAGES[this.reason];
    return this.detail === undefined ? base : `${base} ${this.detail}`;
  }
}

export const FactoryProposedTask = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  kind: FactoryTaskKind,
  complexity: FactoryTaskComplexity,
  brief: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
  dependsOn: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(100))),
  /** Required for a task added while the project runs: why it is needed now. Ignored in a split. */
  reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
});
export type FactoryProposedTask = typeof FactoryProposedTask.Type;

export const FactoryProposeTasksInput = Schema.Struct({
  tasks: Schema.Array(FactoryProposedTask).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  /**
   * For a split: what it covers, what it leaves out and why, and any risk (production data, auth,
   * payments, migrations). Shown above the tasks on the split approval.
   */
  summary: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4000))),
});
export type FactoryProposeTasksInput = typeof FactoryProposeTasksInput.Type;

export const FactoryTaskSummary = Schema.Struct({
  id: FactoryTaskId,
  key: Schema.String,
  title: Schema.String,
  kind: FactoryTaskKind,
  state: FactoryTaskState,
  /** The routed worker model's id. */
  modelRoute: Schema.NullOr(Schema.String),
  stateReason: Schema.NullOr(Schema.String),
});
export type FactoryTaskSummary = typeof FactoryTaskSummary.Type;

export const FactoryProposeTasksResult = Schema.Struct({
  /** The split approval; null for tasks added while the project runs, which start queued. */
  askId: Schema.NullOr(FactoryAskId),
  tasks: Schema.Array(FactoryTaskSummary),
});
export type FactoryProposeTasksResult = typeof FactoryProposeTasksResult.Type;

export const FactoryLeadAnswerInput = Schema.Struct({
  askId: FactoryAskId,
  answer: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
});
export type FactoryLeadAnswerInput = typeof FactoryLeadAnswerInput.Type;

export const FactoryEscalateInput = Schema.Struct({
  /** A worker's open question to hand to the user instead of answering it. */
  askId: Schema.optionalKey(FactoryAskId),
  taskId: Schema.optionalKey(FactoryTaskId),
  kind: Schema.Literals(["decision", "approval"]),
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
  /** For a decision, two to four choices; an approval always offers approve and deny. */
  options: Schema.optionalKey(Schema.Array(FactoryAskOption).check(Schema.isMaxLength(4))),
  recommended: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FactoryEscalateInput = typeof FactoryEscalateInput.Type;

/**
 * Where the lead may move a task while the project runs: send work back (`working` with a
 * `note`), retry an inconclusive check at its own stage (`in_review`, `proving`), reopen
 * (`queued`), fail or cancel. Never while the user owes an answer on the task.
 */
export const FactoryLeadTaskState = Schema.Literals([
  "queued",
  "working",
  "in_review",
  "proving",
  "failed",
  "cancelled",
]);
export type FactoryLeadTaskState = typeof FactoryLeadTaskState.Type;

export const FactorySetTaskStateToolInput = Schema.Struct({
  taskId: FactoryTaskId,
  state: FactoryLeadTaskState,
  note: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
});
export type FactorySetTaskStateToolInput = typeof FactorySetTaskStateToolInput.Type;

export const FactoryProgressInput = Schema.Struct({
  note: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
});
export type FactoryProgressInput = typeof FactoryProgressInput.Type;

export const FactoryWorkerAskInput = Schema.Struct({
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
});
export type FactoryWorkerAskInput = typeof FactoryWorkerAskInput.Type;

/** A pull request (`pullRequestUrl` and `headSha`) or, for an `other` task, a report (`reportPath`). */
export const FactorySubmitInput = Schema.Struct({
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
  pullRequestUrl: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  headSha: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  reportPath: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
});
export type FactorySubmitInput = typeof FactorySubmitInput.Type;

export const FactoryVerdictInput = Schema.Struct({
  verdict: FactoryVerdictValue,
  reasons: TrimmedNonEmptyString.check(Schema.isMaxLength(8000)),
});
export type FactoryVerdictInput = typeof FactoryVerdictInput.Type;

export const FactoryStatusInput = Schema.Struct({
  taskId: Schema.optionalKey(FactoryTaskId),
});
export type FactoryStatusInput = typeof FactoryStatusInput.Type;

export const FactoryStatusResult = Schema.Struct({
  role: FactoryRole,
  project: FactoryProject,
  tasks: Schema.Array(FactoryTaskSummary),
  /** The caller's own task, or the one asked for, with its history. */
  task: Schema.NullOr(FactoryTaskDetail),
  openAsks: Schema.Array(FactoryAsk),
});
export type FactoryStatusResult = typeof FactoryStatusResult.Type;

/** What a task tool returns to the agent: the task as it now stands, briefly. */
export const FactoryTaskToolResult = Schema.Struct({ task: FactoryTaskSummary });
export type FactoryTaskToolResult = typeof FactoryTaskToolResult.Type;

export const FactoryAskToolResult = Schema.Struct({
  askId: FactoryAskId,
  addressedTo: Schema.Literals(["lead", "user"]),
  status: Schema.Literals(["open", "answered", "withdrawn"]),
});
export type FactoryAskToolResult = typeof FactoryAskToolResult.Type;

export const ReportFrictionInput = Schema.Struct({
  description: TrimmedNonEmptyString.check(Schema.isMaxLength(FRICTION_DESCRIPTION_MAX_LENGTH)),
  category: Schema.optionalKey(FrictionCategory),
});
export type ReportFrictionInput = typeof ReportFrictionInput.Type;

export const ReportFrictionResult = Schema.Struct({ id: FrictionReportId });
export type ReportFrictionResult = typeof ReportFrictionResult.Type;

/** An agent starts a factory project in its own thread's project. */
export const FactoryStartProjectToolInput = Schema.Struct({
  document: FactoryDocument,
  title: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});
export type FactoryStartProjectToolInput = typeof FactoryStartProjectToolInput.Type;

export const FactoryStartProjectToolResult = Schema.Struct({
  id: FactoryProjectId,
  title: Schema.String,
  state: FactoryProjectState,
});
export type FactoryStartProjectToolResult = typeof FactoryStartProjectToolResult.Type;
