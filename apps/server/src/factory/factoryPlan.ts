import {
  type FactoryAsk,
  type FactoryAttempt,
  type FactoryProject,
  type FactoryResult,
  type FactorySettings,
  type FactoryTask,
  type FactoryTaskState,
  type FactoryVerdict,
  isFactoryTaskTerminal,
  type ModelSelection,
  ThreadId,
} from "@t3tools/contracts";

import {
  dependenciesDone,
  mayStartWorker,
  reviewerRoute,
  sameModel,
  workerRoute,
} from "./factoryRules.ts";

/** A thread the engine started, as the engine needs to see it. */
export type FactoryThreadState =
  | { readonly kind: "missing" }
  | { readonly kind: "deleted" }
  | {
      readonly kind: "live";
      /** A turn is under way. */
      readonly running: boolean;
      /** No turn runs, but background work or a subagent will wake it. */
      readonly waiting: boolean;
      readonly latestRunId: string | null;
      /** Its last turn ended on its provider's usage limit. */
      readonly usageLimited: boolean;
      readonly model: ModelSelection;
      readonly branch: string | null;
    };

/** A submitted pull request as its host reports it now. */
export interface FactoryPullRequestStatus {
  /** The URL it was read for; a status for an older submission is ignored. */
  readonly url: string;
  readonly state: "open" | "merged" | "closed";
  /** False when it is not in the factory project's own repository. */
  readonly ownRepository: boolean;
  readonly headBranch: string;
  readonly headSha: string | null;
  readonly mergeCommitSha: string | null;
  /**
   * Required checks when the host marks any, else every check. `pending` also covers checks the
   * host could not list and runs waiting for approval; `none` means no checks were reported.
   */
  readonly checks: "passing" | "failing" | "pending" | "none";
  readonly failingCheck: string | null;
  readonly conflicts: boolean;
  /** The host's merge queue dropped it and it is not queued again. */
  readonly mergeQueueRemoval: { readonly reason: string | null; readonly at: string } | null;
}

/** One project as the engine reads it at the start of a pass. */
export interface FactoryProjectView {
  readonly project: FactoryProject;
  readonly tasks: ReadonlyArray<FactoryTask>;
  readonly asks: ReadonlyArray<FactoryAsk>;
  readonly attempts: ReadonlyMap<string, ReadonlyArray<FactoryAttempt>>;
  readonly verdicts: ReadonlyMap<string, ReadonlyArray<FactoryVerdict>>;
  /** The lead's, and every attempt's and reviewer's thread of the live tasks, by id. */
  readonly threads: ReadonlyMap<string, FactoryThreadState>;
  /** Pull request status by task id, for the tasks read this pass. */
  readonly pullRequests: ReadonlyMap<string, FactoryPullRequestStatus>;
  /** Keys of what the engine already did for this project: messages, stops, launches, cleanups. */
  readonly sent: ReadonlySet<string>;
  /** Epoch milliseconds. */
  readonly now: number;
}

export interface WorkerContinuation {
  /** The earlier attempt's branch, which the new worktree starts from. */
  readonly branch: string | null;
  readonly result: FactoryResult | null;
  readonly reviews: ReadonlyArray<string>;
}

export type EngineAction =
  /** Starts the lead on `threadId`, or starts the bound one again if its thread never started. */
  | { readonly _tag: "StartLead"; readonly threadId: ThreadId }
  | {
      readonly _tag: "StartWorker";
      readonly task: FactoryTask;
      readonly model: ModelSelection;
      readonly continuation: WorkerContinuation | null;
    }
  | {
      readonly _tag: "RelaunchWorker";
      readonly task: FactoryTask;
      readonly attempt: FactoryAttempt;
      readonly continuation: WorkerContinuation | null;
    }
  | {
      readonly _tag: "StartReviewer";
      readonly task: FactoryTask;
      readonly threadId: ThreadId;
      readonly model: ModelSelection;
      readonly stage: "review" | "proof";
      /** Earlier verdicts on this task, oldest first. */
      readonly history: ReadonlyArray<FactoryVerdict>;
    }
  | {
      readonly _tag: "RelaunchReviewer";
      readonly task: FactoryTask;
      readonly stage: "review" | "proof";
      readonly history: ReadonlyArray<FactoryVerdict>;
    }
  | {
      readonly _tag: "Move";
      readonly task: FactoryTask;
      readonly to: FactoryTaskState;
      readonly reason: string | null;
    }
  | { readonly _tag: "RecordMerge"; readonly task: FactoryTask; readonly mergeSha: string }
  | {
      readonly _tag: "Message";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly text: string;
    }
  /** Stops the thread's running turn; `key` marks that run as stopped by the factory. */
  | { readonly _tag: "Interrupt"; readonly key: string; readonly threadId: ThreadId }
  /** Stops, archives and removes the worktree of a thread whose work is over. */
  | {
      readonly _tag: "Retire";
      readonly key: string;
      readonly threadId: ThreadId;
      /** A worker's branch carries its pull request, so it stays. */
      readonly keepBranch: boolean;
    }
  | {
      readonly _tag: "AskUser";
      readonly task: FactoryTask | null;
      readonly title: string;
      readonly body: string;
    }
  | { readonly _tag: "CancelProject"; readonly key: string }
  | { readonly _tag: "FinishProject" };

/** Something the lead should act on, keyed so it is delivered once. */
export interface LeadItem {
  readonly key: string;
  readonly text: string;
}

export interface ProjectPlan {
  readonly actions: ReadonlyArray<EngineAction>;
  readonly leadItems: ReadonlyArray<LeadItem>;
}

/** Nudges a quiet worker gets per attempt before the lead hears it stalled. */
const WORKER_NUDGES = 2;
/** Nudges a quiet lead gets per split before the user is asked. */
const SPLIT_NUDGES = 3;
/** Reviewers started per review before the user is asked. */
const REVIEWERS_PER_REVIEW = 2;
/** How long a pull request with no checks at all waits for some to appear. */
const NO_CHECKS_GRACE_MS = 5 * 60 * 1000;

/**
 * Whether the engine started this thread: it names every lead, worker and reviewer after its
 * project or task id. CTO mode leaves these threads to the factory's own cards.
 */
export const isFactoryThread = (threadId: string): boolean =>
  threadId.startsWith("factory-project:") || threadId.startsWith("factory-task:");

/** The option keys of the engine's own asks. */
export const ENGINE_ASK_OPTIONS = [
  { key: "retry", label: "Retry" },
  { key: "cancel", label: "Cancel" },
] as const;

/** A failed task's reason when the user chose to revert it after its after-merge proof failed. */
const REVERT_REASON = "The user chose to revert it after its after-merge proof failed.";

/** Tasks holding a worker slot: at work, or waiting on the user mid-work. */
export const holdsWorkerSlot = (task: Pick<FactoryTask, "state" | "resumeState">) =>
  task.state === "working" || (task.state === "needs_you" && task.resumeState === "working");

const quote = (text: string) => `"${text}"`;

/** One key per time a task enters a state; a state is never entered twice in a millisecond. */
const entryOf = (task: Pick<FactoryTask, "stateChangedAt">) =>
  task.stateChangedAt.replace(/\D/g, "");

/** The key of the message that hands a task back to its worker; a new attempt's prompt covers it. */
export const backKey = (task: Pick<FactoryTask, "id" | "stateChangedAt">) =>
  `back:${task.id}:${entryOf(task)}`;

/** The key recording that the engine started a thread for a task. */
export const launchKey = (taskId: string, role: "worker" | "reviewer", threadId: ThreadId) =>
  `thread:${taskId}:${role}:${threadId}`;

/** The key recording that a lead thread was used, so a replacement lead takes a new id. */
export const leadLaunchKey = (threadId: ThreadId) => `lead-thread:${threadId}`;

const answerText = (ask: FactoryAsk): string => {
  const option = ask.options.find((entry) => entry.key === ask.answer?.optionKey)?.label;
  const text = ask.answer?.text ?? null;
  if (option !== undefined && text !== null) return `${option}: ${text}`;
  return option ?? text ?? "(no answer)";
};

const isServerAsk = (ask: FactoryAsk) => ask.askedBy.role === "server";

const latestBy = <A extends { readonly updatedAt: string }>(items: ReadonlyArray<A>) =>
  items.reduce<A | undefined>(
    (latest, item) => (latest === undefined || item.updatedAt >= latest.updatedAt ? item : latest),
    undefined,
  );

/** A live thread whose turn ended and nothing is waiting to wake it. */
const quiet = (
  state: FactoryThreadState | undefined,
): state is Extract<FactoryThreadState, { kind: "live" }> & { latestRunId: string } =>
  state?.kind === "live" && !state.running && !state.waiting && state.latestRunId !== null;

const reviewHistory = (verdicts: ReadonlyArray<FactoryVerdict>) =>
  verdicts
    .filter((verdict) => verdict.stage === "review" && verdict.verdict === "changes_requested")
    .map((verdict) => verdict.reasons);

const backText = (task: FactoryTask) => {
  const why = task.stateReason === null ? "." : `: ${task.stateReason}`;
  const next =
    task.result?.kind === "pull_request"
      ? "Fix it, push to the same pull request, and submit again with `factory_submit`."
      : task.result?.kind === "report"
        ? "Update your report and submit again with `factory_submit` and its `reportPath`."
        : "Continue your task, and submit with `factory_submit` when it's done.";
  return `Your task ${quote(task.title)} is back with you${why}\n${next}`;
};

const RESUME_TEXT =
  "Your factory project was paused and is running again. Continue where you stopped.";

/**
 * What one pass should do for a project, from its stored state alone. Every action is keyed by
 * the state it answers, so planning the same state again plans nothing the engine has not done.
 */
export const planProject = (
  view: FactoryProjectView,
  settings: FactorySettings,
  /** Tasks holding a worker in other running projects, which count against the same caps. */
  runningElsewhere: ReadonlyArray<Pick<FactoryTask, "kind">>,
): ProjectPlan => {
  const { project, tasks, asks, threads, sent } = view;
  const actions: Array<EngineAction> = [];
  const leadItems: Array<LeadItem> = [];
  const running: Array<Pick<FactoryTask, "kind">> = [
    ...runningElsewhere,
    ...(project.state === "running" ? tasks.filter(holdsWorkerSlot) : []),
  ];
  const lead = project.leadThreadId === null ? undefined : threads.get(project.leadThreadId);
  const openServerAsk = (taskId: string | null) =>
    asks.some((ask) => ask.status === "open" && isServerAsk(ask) && ask.taskId === taskId);
  const item = (key: string, text: string) => {
    if (!sent.has(key)) leadItems.push({ key, text });
  };
  const message = (key: string, threadId: ThreadId, text: string) => {
    if (!sent.has(key)) actions.push({ _tag: "Message", key, threadId, text });
  };
  const countSent = (prefix: string) => [...sent].filter((key) => key.startsWith(prefix)).length;
  /** Whether the run the thread last ended was stopped by the factory pausing the project. */
  const stoppedByPause = (threadId: ThreadId, state: FactoryThreadState | undefined) =>
    quiet(state) && sent.has(`stopped:${threadId}:${state.latestRunId}`);
  /** A free worker slot under the caps, taken for `task`. */
  const takeSlot = (task: FactoryTask) => {
    if (!mayStartWorker(task, running, settings)) return false;
    running.push(task);
    return true;
  };

  // A server ask about the whole project answered "cancel" ends it, once; "retry" lets this run.
  for (const ask of asks) {
    const key = `cancel:${ask.id}`;
    if (
      isServerAsk(ask) &&
      ask.taskId === null &&
      ask.status === "answered" &&
      ask.answer?.optionKey === "cancel" &&
      !sent.has(key) &&
      project.state !== "cancelled" &&
      project.state !== "done"
    ) {
      actions.push({ _tag: "CancelProject", key });
      return { actions, leadItems };
    }
  }

  if (project.state === "paused" || project.state === "cancelled") {
    const roleThreads = [
      project.leadThreadId,
      ...tasks.flatMap((task) =>
        isFactoryTaskTerminal(task.state) ? [] : [task.workerThreadId, task.reviewerThreadId],
      ),
    ];
    for (const threadId of roleThreads) {
      if (threadId === null) continue;
      const state = threads.get(threadId);
      if (state?.kind !== "live" || !state.running || state.latestRunId === null) continue;
      const key = `stopped:${threadId}:${state.latestRunId}`;
      if (!sent.has(key)) actions.push({ _tag: "Interrupt", key, threadId });
    }
    return { actions, leadItems };
  }

  if (project.state === "splitting" || project.state === "running") planLeadThread();
  if (project.state === "splitting") planSplit();
  if (project.state === "splitting" || project.state === "running") {
    planAsks();
    planLead();
  }
  if (project.state !== "running") return { actions, leadItems };

  // Work already under way gets free slots before new tasks start.
  for (const task of tasks) if (task.state !== "queued") planTask(task);
  for (const task of tasks) if (task.state === "queued") planTask(task);

  const live = tasks.filter((task) => task.state !== "cancelled");
  if (
    live.length > 0 &&
    live.every((task) => task.state === "done") &&
    tasks.every((task) => isFactoryTaskTerminal(task.state))
  ) {
    actions.push({ _tag: "FinishProject" });
  }
  return { actions, leadItems };

  /** A lead whose thread never started starts; a deleted or released one gets a fresh thread. */
  function planLeadThread() {
    if (openServerAsk(null)) return;
    const bound = project.leadThreadId;
    if (bound !== null && (lead === undefined || lead.kind === "missing")) {
      actions.push({ _tag: "StartLead", threadId: bound });
      return;
    }
    if (bound !== null && lead?.kind !== "deleted") return;
    for (let number = 1; ; number += 1) {
      const threadId = ThreadId.make(`${project.id}:lead${number === 1 ? "" : `:${number}`}`);
      if (threadId !== bound && !sent.has(leadLaunchKey(threadId))) {
        actions.push({ _tag: "StartLead", threadId });
        return;
      }
    }
  }

  function planSplit() {
    if (!quiet(lead) || project.leadThreadId === null) return;
    if (stoppedByPause(project.leadThreadId, lead)) return;
    // Each redo or retry starts the reminders over.
    const restart = latestBy(
      asks.filter(
        (ask) =>
          ask.status === "answered" &&
          ((ask.kind === "split_approval" && ask.answer?.optionKey === "redo") ||
            (isServerAsk(ask) && ask.taskId === null && ask.answer?.optionKey === "retry")),
      ),
    );
    const prefix = `split:${project.id}:${restart?.id ?? "start"}:`;
    if (countSent(prefix) < SPLIT_NUDGES) {
      const redo = restart?.kind === "split_approval" ? restart : undefined;
      item(
        `${prefix}${lead.latestRunId}`,
        redo === undefined
          ? "The project still has no split. Read the design document and propose the tasks with `factory_propose_tasks`."
          : `The user asked for a new split${redo.answer?.text ? `: ${redo.answer.text}` : "."} Propose the tasks again with \`factory_propose_tasks\`.`,
      );
    } else if (!openServerAsk(null)) {
      actions.push({
        _tag: "AskUser",
        task: null,
        title: `The lead of ${project.title} stopped without proposing tasks`,
        body: `It was reminded ${SPLIT_NUDGES} times. Retry wakes it again; Cancel ends the project.`,
      });
    }
  }

  function planLead() {
    if (project.leadThreadId === null || !quiet(lead)) return;
    if (stoppedByPause(project.leadThreadId, lead)) {
      item(`resume:${project.leadThreadId}:${lead.latestRunId}`, RESUME_TEXT);
      return;
    }
    const fallback = settings.plannerFallbackModel;
    if (lead.usageLimited && fallback !== null && !sameModel(lead.model, fallback)) {
      item(
        `fallback:${project.id}:${lead.latestRunId}`,
        "Your last turn stopped on your provider's usage limit. Continue where you stopped.",
      );
    }
  }

  function planAsks() {
    for (const ask of asks) {
      if (ask.kind === "question" && ask.addressedTo === "lead" && ask.status === "open") {
        const task = tasks.find((entry) => entry.id === ask.taskId);
        item(
          `question:${ask.id}`,
          `A worker asks about ${task === undefined ? "its task" : quote(task.title)} (ask \`${ask.id}\`):\n${ask.body}\nAnswer with \`factory_answer\`, or hand it to the user with \`factory_escalate\` and this \`askId\`.`,
        );
      }
      if (ask.status !== "answered" || ask.answer === null) continue;
      if (ask.answer.by === "lead" && ask.askedBy.role === "worker") {
        const task = tasks.find((entry) => entry.id === ask.taskId);
        const asker = ask.askedBy.threadId;
        if (
          task !== undefined &&
          asker !== null &&
          task.workerThreadId === asker &&
          !isFactoryTaskTerminal(task.state)
        ) {
          message(
            `answer:${ask.id}`,
            asker,
            `The lead answered your question:\n${ask.answer.text ?? ""}`,
          );
        }
      }
      if (
        ask.answer.by === "user" &&
        (ask.askedBy.role === "lead" || ask.askedBy.role === "worker")
      ) {
        item(`answer:${ask.id}`, `The user answered ${quote(ask.title)}: ${answerText(ask)}`);
      }
    }
  }

  function planTask(task: FactoryTask) {
    const attempts = view.attempts.get(task.id) ?? [];
    const attempt = attempts.at(-1);
    const verdicts = view.verdicts.get(task.id) ?? [];
    const status =
      task.result?.kind === "pull_request" ? view.pullRequests.get(task.id) : undefined;
    const pullRequest =
      status !== undefined && task.result?.kind === "pull_request"
        ? status.url === task.result.pullRequestUrl
          ? status
          : undefined
        : undefined;
    const worker = task.workerThreadId === null ? undefined : threads.get(task.workerThreadId);
    const move = (to: FactoryTaskState, reason: string | null) =>
      actions.push({ _tag: "Move", task, to, reason });
    /** Back to the worker, once a worker slot is free. */
    const backToWorker = (reason: string) => {
      if (takeSlot(task)) move("working", reason);
    };
    const route = workerRoute(task, settings, { attempts, verdicts });
    const noWorkerModel = () =>
      actions.push({
        _tag: "AskUser",
        task,
        title: `No worker model is set for ${task.title}`,
        body: "Pick worker models in the agent factory settings, then Retry.",
      });
    const branchOf = (threadId: ThreadId | null) => {
      const state = threadId === null ? undefined : threads.get(threadId);
      return state?.kind === "live" ? state.branch : null;
    };
    const continueFrom = (from: FactoryAttempt | undefined): WorkerContinuation => ({
      branch: from === undefined ? null : branchOf(from.workerThreadId),
      result: task.result ?? from?.result ?? null,
      reviews: reviewHistory(verdicts),
    });

    if (isFactoryTaskTerminal(task.state)) {
      retireThreads(task, null);
    } else {
      retireThreads(task, task.reviewerThreadId);
    }

    switch (task.state) {
      case "queued": {
        if (!dependenciesDone(task, tasks)) return;
        if (route === null) {
          noWorkerModel();
          return;
        }
        if (!takeSlot(task)) return;
        actions.push({ _tag: "StartWorker", task, model: route, continuation: null });
        return;
      }
      case "working": {
        if (task.workerThreadId === null) {
          // Reopening the project let go of a worker another project now holds.
          move("queued", "Its worker thread was lost.");
          return;
        }
        if (attempt === undefined) return;
        if (worker === undefined || worker.kind === "missing") {
          actions.push({
            _tag: "RelaunchWorker",
            task,
            attempt,
            continuation: attempt.number > 1 ? continueFrom(attempts.at(-2)) : null,
          });
          return;
        }
        if (worker.kind === "deleted") {
          move("queued", "The worker's thread was deleted.");
          return;
        }
        if (!sent.has(backKey(task))) {
          message(backKey(task), task.workerThreadId, backText(task));
          return;
        }
        if (!quiet(worker)) return;
        if (stoppedByPause(task.workerThreadId, worker)) {
          message(
            `resume:${task.workerThreadId}:${worker.latestRunId}`,
            task.workerThreadId,
            RESUME_TEXT,
          );
          return;
        }
        const waitingOnLead = asks.some(
          (ask) => ask.status === "open" && ask.taskId === task.id && ask.askedBy.role === "worker",
        );
        if (waitingOnLead) return;
        if (worker.usageLimited) {
          item(
            `limited:${task.id}:${worker.latestRunId}`,
            `The worker on ${quote(task.title)} (task \`${task.id}\`) stopped on its provider's usage limit. Requeue it for a fresh worker once the limit resets (\`factory_set_task_state\` \`queued\`), or ask the user.`,
          );
          return;
        }
        const prefix = `nudge:${task.id}:${attempt.number}:`;
        if (countSent(prefix) < WORKER_NUDGES) {
          message(
            `${prefix}${worker.latestRunId}`,
            task.workerThreadId,
            "Your factory task is still open and your last turn ended without submitting. Continue it. When it's done, submit with `factory_submit`; if you're blocked, ask with `factory_ask`.",
          );
        } else {
          item(
            `stalled:${task.id}:${attempt.number}`,
            `The worker on ${quote(task.title)} (task \`${task.id}\`) stopped without submitting, after ${WORKER_NUDGES} reminders. Requeue it for a fresh worker (\`factory_set_task_state\` \`queued\`), fail or cancel it, or ask the user.`,
          );
        }
        return;
      }
      case "awaiting_checks": {
        if (pullRequest === undefined || task.result?.kind !== "pull_request") return;
        const branches = new Set(
          attempts.flatMap((entry) => {
            const branch = branchOf(entry.workerThreadId);
            return branch === null ? [] : [branch];
          }),
        );
        if (!pullRequest.ownRepository) {
          backToWorker(
            `The pull request ${task.result.pullRequestUrl} is not in this project's repository. Open it there and submit that one.`,
          );
        } else if (pullRequest.state === "closed") {
          backToWorker("The pull request was closed without merging.");
        } else if (branches.size > 0 && !branches.has(pullRequest.headBranch)) {
          backToWorker(
            `The pull request is from branch ${pullRequest.headBranch}, not your branch (${[...branches].join(", ")}). Submit the pull request of your own branch.`,
          );
        } else if (pullRequest.headSha !== null && pullRequest.headSha !== task.result.headSha) {
          backToWorker(
            `The pull request's head is ${pullRequest.headSha}, not the ${task.result.headSha} you submitted. Submit again with the head you want reviewed.`,
          );
        } else if (pullRequest.conflicts) {
          backToWorker(
            "The pull request conflicts with its base branch. Rebase or merge the base, push, and submit again.",
          );
        } else if (pullRequest.checks === "failing") {
          backToWorker(`A required check failed: ${pullRequest.failingCheck ?? "unknown"}.`);
        } else if (
          pullRequest.checks === "passing" ||
          pullRequest.state === "merged" ||
          (pullRequest.checks === "none" &&
            view.now - Date.parse(task.stateChangedAt) >= NO_CHECKS_GRACE_MS)
        ) {
          move("in_review", null);
        }
        return;
      }
      case "in_review":
      case "proving": {
        planReview(task, task.state === "in_review" ? "review" : "proof", attempt, verdicts);
        return;
      }
      case "changes_requested": {
        if (route === null) {
          noWorkerModel();
          return;
        }
        if (!takeSlot(task)) return;
        const reasons = verdicts.findLast((verdict) => verdict.stage === "review")?.reasons ?? null;
        if (
          worker?.kind === "live" &&
          attempt !== undefined &&
          sameModel(route, attempt.workerModel)
        ) {
          move(
            "working",
            reasons === null
              ? "The review asked for changes."
              : `The review asked for changes:\n${reasons}`,
          );
          return;
        }
        actions.push({
          _tag: "StartWorker",
          task,
          model: route,
          continuation: continueFrom(attempt),
        });
        return;
      }
      case "approved": {
        if (task.result?.kind !== "pull_request") return;
        move(project.mergeMode === "full_send" ? "merging" : "awaiting_merge", null);
        return;
      }
      case "awaiting_merge":
      case "merging": {
        if (task.state === "merging" && task.result?.kind === "pull_request") {
          item(
            `merge:${task.id}:${entryOf(task)}`,
            `${quote(task.title)} passed review. Merge ${task.result.pullRequestUrl} (head ${task.result.headSha}) once its checks are green. The factory sees the merge and starts the after-merge proof. If the merge fails, send it back with \`factory_set_task_state\` \`working\` and the reason.`,
          );
        }
        if (pullRequest === undefined || task.result?.kind !== "pull_request") return;
        if (pullRequest.state === "merged") {
          // Until the host names the merge commit, the proof has nothing to check out.
          if (pullRequest.mergeCommitSha !== null) {
            actions.push({ _tag: "RecordMerge", task, mergeSha: pullRequest.mergeCommitSha });
          }
        } else if (pullRequest.state === "closed") {
          backToWorker("The pull request was closed without merging.");
        } else if (pullRequest.headSha !== null && pullRequest.headSha !== task.result.headSha) {
          backToWorker(
            `Commits were pushed after the review: the head is ${pullRequest.headSha}, the review checked ${task.result.headSha}. Submit again so the new commits are reviewed.`,
          );
        } else if (pullRequest.checks === "failing") {
          backToWorker(`A required check failed: ${pullRequest.failingCheck ?? "unknown"}.`);
        } else if (pullRequest.conflicts) {
          backToWorker("The pull request conflicts with its base branch.");
        } else if (
          task.state === "merging" &&
          pullRequest.mergeQueueRemoval !== null &&
          Date.parse(pullRequest.mergeQueueRemoval.at) >= Date.parse(task.stateChangedAt)
        ) {
          backToWorker(
            `The merge queue removed the pull request${pullRequest.mergeQueueRemoval.reason === null ? "." : `: ${pullRequest.mergeQueueRemoval.reason}`}`,
          );
        }
        return;
      }
      case "review_inconclusive": {
        const stage = task.inconclusiveStage ?? null;
        const retry =
          stage === null
            ? ""
            : `start a fresh ${stage === "review" ? "review" : "after-merge proof"} (\`factory_set_task_state\` \`${stage === "review" ? "in_review" : "proving"}\`), `;
        item(
          `inconclusive:${task.id}:${entryOf(task)}`,
          `The check of ${quote(task.title)} (task \`${task.id}\`) was inconclusive: ${task.stateReason ?? "no reason given"}\nYou can ${retry}send it back to its worker (\`working\`) with a note, fail or cancel it, or ask the user.`,
        );
        return;
      }
      case "failed": {
        if (task.stateReason === REVERT_REASON && task.result?.kind === "pull_request") {
          item(
            `revert:${task.id}:${entryOf(task)}`,
            `The after-merge proof of ${quote(task.title)} failed and the user chose to revert it. Propose one follow-up task with \`factory_propose_tasks\` that reverts ${task.result.pullRequestUrl} through its own pull request; don't revert it yourself.`,
          );
          return;
        }
        item(
          `failed:${task.id}:${entryOf(task)}`,
          `${quote(task.title)} (task \`${task.id}\`) failed: ${task.stateReason ?? "no reason given"}\nReopen it (\`factory_set_task_state\` \`queued\`), leave it failed, or ask the user whether it matters.`,
        );
        return;
      }
      case "needs_you": {
        const toUser = asks.filter((ask) => ask.taskId === task.id && ask.addressedTo === "user");
        if (toUser.some((ask) => ask.status === "open")) return;
        const resume = task.resumeState;
        const latest = latestBy(toUser.filter((ask) => ask.updatedAt >= task.stateChangedAt));
        if (latest?.status === "answered" && latest.answer !== null) {
          const key = latest.answer.optionKey;
          if (latest.kind === "failed_proof") {
            if (key === "retry") move("proving", "The user asked to run the proof again.");
            else if (key === "stop") move("failed", "The user stopped it after the failed proof.");
            else if (key === "revert") move("failed", REVERT_REASON);
            else
              move(
                "review_inconclusive",
                `After the failed proof the user chose: ${answerText(latest)}`,
              );
            return;
          }
          if (isServerAsk(latest) && key === "cancel") {
            move("cancelled", "Cancelled by the user.");
            return;
          }
          if (resume !== null) {
            move(resume, `The user answered ${quote(latest.title)}: ${answerText(latest)}`);
          }
          return;
        }
        if (resume !== null) move(resume, null);
        return;
      }
      case "proposed":
      case "done":
      case "cancelled":
        return;
    }
  }

  function planReview(
    task: FactoryTask,
    stage: "review" | "proof",
    attempt: FactoryAttempt | undefined,
    verdicts: ReadonlyArray<FactoryVerdict>,
  ) {
    // Reviewers belong to one entry into this state: one that a pause, a retry or an older
    // review left behind is not this review's.
    const prefix = `${task.id}:${stage}:${entryOf(task)}:`;
    const current =
      task.reviewerThreadId?.startsWith(prefix) === true ? task.reviewerThreadId : null;
    const author =
      attempt?.workerModel?.model ?? task.modelRoute?.model ?? settings.workerModel?.model;
    // Every reviewer of this entry gets its own thread, so none is started twice.
    const idOf = (number: number) => ThreadId.make(`${prefix}${number}`);
    let launched = 0;
    while (sent.has(launchKey(task.id, "reviewer", idOf(launched + 1)))) launched += 1;
    const startReviewer = () => {
      if (launched >= REVIEWERS_PER_REVIEW) {
        actions.push({
          _tag: "AskUser",
          task,
          title: `Reviewers of ${task.title} stopped without a verdict`,
          body: `${launched} reviewers stopped without recording a verdict. Retry starts a fresh reviewer; Cancel cancels the task.`,
        });
        return;
      }
      const route =
        author === undefined
          ? ({ _tag: "none", reason: "not_configured" } as const)
          : reviewerRoute(author, settings.reviewers);
      if (route._tag === "none") {
        actions.push({
          _tag: "AskUser",
          task,
          title: `No reviewer can check ${task.title}`,
          body:
            route.reason === "not_configured"
              ? `No reviewer is set for work by ${author ?? "this model"}. Set one in the agent factory settings, then Retry.`
              : route.reason === "same_family"
                ? `The reviewer set for work by ${author} is from the same model family. Pick another family in the agent factory settings, then Retry.`
                : "A GPT model is set as the reviewer, and GPT models never review. Pick another in the agent factory settings, then Retry.",
        });
        return;
      }
      actions.push({
        _tag: "StartReviewer",
        task,
        threadId: idOf(launched + 1),
        model: route.model,
        stage,
        history: verdicts,
      });
    };
    if (current === null) {
      startReviewer();
      return;
    }
    const reviewer = threads.get(current);
    if (reviewer === undefined || reviewer.kind === "missing") {
      actions.push({ _tag: "RelaunchReviewer", task, stage, history: verdicts });
      return;
    }
    if (reviewer.kind === "live" && !quiet(reviewer)) return;
    if (reviewer.kind === "live") {
      if (stoppedByPause(current, reviewer)) {
        message(`resume:${current}:${reviewer.latestRunId}`, current, RESUME_TEXT);
        return;
      }
      const nudge = `nudge:${current}:`;
      if (countSent(nudge) === 0) {
        message(
          `${nudge}${reviewer.latestRunId}`,
          current,
          "Your turn ended without a verdict. Finish the check and record it with `factory_verdict` (approve, changes_requested or inconclusive).",
        );
        return;
      }
    }
    // Stopped without a verdict after a reminder, or deleted: a fresh reviewer, then the user.
    startReviewer();
  }

  /** Retires the task's reviewers other than `keep`, or every thread of a task that ended. */
  function retireThreads(task: FactoryTask, keep: ThreadId | null) {
    const ended = isFactoryTaskTerminal(task.state);
    const prefix = `thread:${task.id}:`;
    for (const key of sent) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const role = rest.startsWith("worker:") ? "worker" : "reviewer";
      const threadId = ThreadId.make(rest.slice(role.length + 1));
      if (threadId === keep || (!ended && role === "worker")) continue;
      const retired = `retired:${threadId}`;
      if (!sent.has(retired)) {
        actions.push({ _tag: "Retire", key: retired, threadId, keepBranch: role === "worker" });
      }
    }
  }
};
