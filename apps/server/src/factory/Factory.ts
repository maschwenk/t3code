import type {
  FactoryAnswerAskInput,
  FactoryAsk,
  FactoryAskOption,
  FactoryAttempt,
  FactoryCreateProjectInput,
  FactoryError,
  FactoryEscalateInput,
  FactoryEvent,
  FactoryGetTaskInput,
  FactoryLeadAnswerInput,
  FactoryMergeMode,
  FactoryProgressInput,
  FactoryProject,
  FactoryProjectId,
  FactoryProjectState,
  FactoryProposeTasksInput,
  FactoryProposeTasksResult,
  FactoryReopenAskInput,
  FactoryRole,
  FactorySetProjectStateInput,
  FactorySetTaskStateInput,
  FactorySetTaskStateToolInput,
  FactorySnapshot,
  FactoryStatusInput,
  FactoryStatusResult,
  FactoryStreamItem,
  FactorySubmitInput,
  FactoryTask,
  FactoryTaskDetail,
  FactoryTaskId,
  FactoryTaskState,
  FactoryVerdict,
  FactoryVerdictInput,
  FactoryWorkerAskInput,
  FrictionListInput,
  FrictionListResult,
  FrictionReport,
  ModelSelection,
  ReportFrictionInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

/** The thread calling an agent tool. Role checks compare it with the project's and task's threads. */
export interface FactoryCaller {
  readonly threadId: ThreadId;
}

/** A role a thread holds now: the project's lead, or the current worker or reviewer of a task. */
export interface FactoryRoleBinding {
  readonly role: FactoryRole;
  readonly projectId: FactoryProjectId;
  readonly taskId: FactoryTaskId | null;
}

/** An ask the server code opens for the user, outside a lead's escalation. */
export interface FactoryOpenAskInput {
  readonly projectId: FactoryProjectId;
  readonly taskId: FactoryTaskId | null;
  readonly kind: "decision" | "approval";
  readonly title: string;
  readonly body: string;
  readonly options: ReadonlyArray<FactoryAskOption>;
  readonly recommended: string | null;
}

/**
 * The factory's state, with the transition tables enforced on every write. Asks bound to a state
 * (`split_approval`, `merge`, `failed_proof`) open and withdraw with it; an ending task or project
 * withdraws its open asks. The scheduler reacts to `events`; agent tools reach the role checks.
 */
export class Factory extends Context.Service<
  Factory,
  {
    /** `factory.enabled` in settings. Clients and tools are refused while it is off. */
    readonly enabled: Effect.Effect<boolean>;

    // Client calls (WebSocket).
    readonly createProject: (
      input: FactoryCreateProjectInput,
    ) => Effect.Effect<FactoryProject, FactoryError>;
    /** pause ⇄ resume, cancel, and reopen to `splitting` or `running` by whether the split was approved. */
    readonly setProjectState: (
      input: FactorySetProjectStateInput,
    ) => Effect.Effect<FactoryProject, FactoryError>;
    /** cancel, or reopen a failed or cancelled task to `queued`. */
    readonly setTaskState: (
      input: FactorySetTaskStateInput,
    ) => Effect.Effect<FactoryTask, FactoryError>;
    /**
     * The user answers an open ask addressed to them. `split_approval` applies itself: start
     * (either mode) runs the project and queues its proposed tasks, redo returns it to splitting
     * and cancels them, cancel cancels it. `merge` with `merge` moves the task to `merging`; `hold`
     * leaves it awaiting merge. Other answers only record; the scheduler acts on the event.
     */
    readonly answerAsk: (input: FactoryAnswerAskInput) => Effect.Effect<FactoryAsk, FactoryError>;
    /** Opens an answered or withdrawn ask again while its task or project is still live. */
    readonly reopenAsk: (input: FactoryReopenAskInput) => Effect.Effect<FactoryAsk, FactoryError>;
    readonly getTask: (
      input: FactoryGetTaskInput,
    ) => Effect.Effect<FactoryTaskDetail, FactoryError>;
    readonly snapshot: Effect.Effect<FactorySnapshot, FactoryError>;
    /** The snapshot, then every event. Fails with `disabled` while the factory is off. */
    readonly subscribe: Stream.Stream<FactoryStreamItem, FactoryError>;
    readonly listFriction: (
      input: FrictionListInput,
    ) => Effect.Effect<FrictionListResult, FactoryError>;

    // Server code: the scheduler and the CTO cards.
    /** Every change after it is saved, in order. */
    readonly events: Stream.Stream<FactoryEvent>;
    readonly getProject: (
      projectId: FactoryProjectId,
    ) => Effect.Effect<FactoryProject, FactoryError>;
    readonly listTasks: (
      projectId: FactoryProjectId,
    ) => Effect.Effect<ReadonlyArray<FactoryTask>, FactoryError>;
    readonly setLeadThread: (
      projectId: FactoryProjectId,
      threadId: ThreadId | null,
    ) => Effect.Effect<FactoryProject, FactoryError>;
    readonly transitionProject: (
      projectId: FactoryProjectId,
      to: FactoryProjectState,
      options?: { readonly mergeMode?: FactoryMergeMode },
    ) => Effect.Effect<FactoryProject, FactoryError>;
    /** Any move the task table allows; `reason` becomes the task's `stateReason`. */
    readonly transitionTask: (
      taskId: FactoryTaskId,
      to: FactoryTaskState,
      options?: { readonly reason?: string | null },
    ) => Effect.Effect<FactoryTask, FactoryError>;
    /** Records a new worker thread on a `queued` or `changes_requested` task and moves it to `working`. */
    readonly startAttempt: (
      taskId: FactoryTaskId,
      worker: { readonly threadId: ThreadId; readonly model: ModelSelection },
    ) => Effect.Effect<
      { readonly task: FactoryTask; readonly attempt: FactoryAttempt },
      FactoryError
    >;
    /** Records the reviewer of an `in_review` task, or the proof checker of a `proving` one. */
    readonly startReview: (
      taskId: FactoryTaskId,
      reviewer: { readonly threadId: ThreadId; readonly model: ModelSelection },
    ) => Effect.Effect<FactoryTask, FactoryError>;
    /** Opens an ask to the user; on a task it moves the task to `needs_you`. */
    readonly openAsk: (input: FactoryOpenAskInput) => Effect.Effect<FactoryAsk, FactoryError>;
    readonly withdrawAsk: (askId: FactoryAsk["id"]) => Effect.Effect<FactoryAsk, FactoryError>;
    /** Roles the thread holds now; empty for threads outside the factory. */
    readonly rolesOf: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<FactoryRoleBinding>>;

    // Agent tools, each refused to a caller without the role.
    /** Lead, while splitting: saves the proposed tasks and opens the split approval. */
    readonly proposeTasks: (
      caller: FactoryCaller,
      input: FactoryProposeTasksInput,
    ) => Effect.Effect<FactoryProposeTasksResult, FactoryError>;
    /** Lead: answers a worker's open question. */
    readonly leadAnswer: (
      caller: FactoryCaller,
      input: FactoryLeadAnswerInput,
    ) => Effect.Effect<FactoryAsk, FactoryError>;
    /** Lead: hands a worker's question, or a new one, to the user. */
    readonly escalate: (
      caller: FactoryCaller,
      input: FactoryEscalateInput,
    ) => Effect.Effect<FactoryAsk, FactoryError>;
    readonly leadSetTaskState: (
      caller: FactoryCaller,
      input: FactorySetTaskStateToolInput,
    ) => Effect.Effect<FactoryTask, FactoryError>;
    /** Worker. */
    readonly postProgress: (
      caller: FactoryCaller,
      input: FactoryProgressInput,
    ) => Effect.Effect<FactoryTask, FactoryError>;
    /** Worker: a question for the lead. */
    readonly askLead: (
      caller: FactoryCaller,
      input: FactoryWorkerAskInput,
    ) => Effect.Effect<FactoryAsk, FactoryError>;
    /**
     * Worker: a pull request moves the task to `awaiting_checks`; a report (`other` tasks only)
     * goes straight to `in_review`.
     */
    readonly submitResult: (
      caller: FactoryCaller,
      input: FactorySubmitInput,
    ) => Effect.Effect<FactoryTask, FactoryError>;
    /**
     * Reviewer. On `in_review`: approve → `approved` (`done` for a report), changes_requested →
     * `changes_requested` (`failed` at `maxRejections`), inconclusive → `review_inconclusive`.
     * On `proving`: approve → `done`, changes_requested → `needs_you` with a `failed_proof` ask,
     * inconclusive → `review_inconclusive`.
     */
    readonly recordVerdict: (
      caller: FactoryCaller,
      input: FactoryVerdictInput,
    ) => Effect.Effect<
      { readonly task: FactoryTask; readonly verdict: FactoryVerdict },
      FactoryError
    >;
    /** Any role: the project and its tasks, with the caller's own task in detail. */
    readonly status: (
      caller: FactoryCaller,
      input: FactoryStatusInput,
    ) => Effect.Effect<FactoryStatusResult, FactoryError>;
    /** Any thread. The factory project and task come from the thread's roles. */
    readonly reportFriction: (report: {
      readonly threadId: ThreadId | null;
      readonly model: string | null;
      readonly input: ReportFrictionInput;
    }) => Effect.Effect<FrictionReport, FactoryError>;
  }
>()("t3/factory/Factory") {}
