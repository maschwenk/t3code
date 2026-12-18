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
  type ThreadId,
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

export interface FactoryPullRequestStatus {
  readonly state: "open" | "merged" | "closed";
  /** Required checks when the host marks any, else every check. No checks counts as passing. */
  readonly checks: "passing" | "failing" | "pending";
  readonly failingCheck: string | null;
  readonly conflicts: boolean;
}

/** One project as the engine reads it at the start of a pass. */
export interface FactoryProjectView {
  readonly project: FactoryProject;
  readonly tasks: ReadonlyArray<FactoryTask>;
  readonly asks: ReadonlyArray<FactoryAsk>;
  readonly attempts: ReadonlyMap<string, ReadonlyArray<FactoryAttempt>>;
  readonly verdicts: ReadonlyMap<string, ReadonlyArray<FactoryVerdict>>;
  /** Every thread the project's roles name, by id. */
  readonly threads: ReadonlyMap<string, FactoryThreadState>;
  /** Pull request status by task id; only on passes that read pull requests. */
  readonly pullRequests: ReadonlyMap<string, FactoryPullRequestStatus> | undefined;
  /** Keys of messages and wake-ups already delivered for this project. */
  readonly sent: ReadonlySet<string>;
}

export interface WorkerContinuation {
  /** The earlier attempt's branch, which the new worktree starts from. */
  readonly branch: string | null;
  readonly result: FactoryResult | null;
  readonly reviews: ReadonlyArray<string>;
}

export type EngineAction =
  | { readonly _tag: "StartLead" }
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
  | {
      readonly _tag: "Message";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly text: string;
    }
  | {
      readonly _tag: "Interrupt";
      readonly key: string;
      readonly threadIds: ReadonlyArray<ThreadId>;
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
/** Nudges a quiet lead gets per project while it owes the split. */
const SPLIT_NUDGES = 3;

/** The askId-free option keys of the engine's own asks. */
export const ENGINE_ASK_OPTIONS = [
  { key: "retry", label: "Retry" },
  { key: "cancel", label: "Cancel" },
] as const;

const quote = (text: string) => `"${text}"`;

/** A failed task's reason when the user chose to revert it after its after-merge proof failed. */
const REVERT_REASON = "The user chose to revert it after its after-merge proof failed.";

const answerText = (ask: FactoryAsk): string => {
  const option = ask.options.find((entry) => entry.key === ask.answer?.optionKey)?.label;
  const text = ask.answer?.text ?? null;
  if (option !== undefined && text !== null) return `${option}: ${text}`;
  return option ?? text ?? "(no answer)";
};

const isServerAsk = (ask: FactoryAsk) => ask.askedBy.role === "server";

/** A live thread whose turn ended and nothing is waiting to wake it. */
const quiet = (
  state: FactoryThreadState | undefined,
): state is Extract<FactoryThreadState, { kind: "live" }> & { latestRunId: string } =>
  state?.kind === "live" && !state.running && !state.waiting && state.latestRunId !== null;

const reviewHistory = (verdicts: ReadonlyArray<FactoryVerdict>) =>
  verdicts
    .filter((verdict) => verdict.stage === "review" && verdict.verdict === "changes_requested")
    .map((verdict) => verdict.reasons);

/**
 * What one pass should do for a project, from its stored state alone. Every action is keyed by
 * the state it answers, so planning the same state again plans nothing the engine has not done.
 */
export const planProject = (
  view: FactoryProjectView,
  settings: FactorySettings,
  /** Tasks with a worker at work in other projects, which count against the same caps. */
  runningElsewhere: ReadonlyArray<Pick<FactoryTask, "kind">>,
): ProjectPlan => {
  const { project, tasks, asks, threads, sent } = view;
  const actions: Array<EngineAction> = [];
  const leadItems: Array<LeadItem> = [];
  const running = [...runningElsewhere, ...tasks.filter((task) => task.state === "working")];
  const lead = project.leadThreadId === null ? undefined : threads.get(project.leadThreadId);
  const openServerAsk = (taskId: string | null) =>
    asks.some((ask) => ask.status === "open" && isServerAsk(ask) && ask.taskId === taskId);
  const item = (key: string, text: string) => {
    if (!sent.has(key)) leadItems.push({ key, text });
  };
  const message = (key: string, threadId: ThreadId, text: string) => {
    if (!sent.has(key)) actions.push({ _tag: "Message", key, threadId, text });
  };
  const sentWithPrefix = (prefix: string) => [...sent].filter((key) => key.startsWith(prefix));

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
    const busy = tasks.flatMap((task) =>
      isFactoryTaskTerminal(task.state)
        ? []
        : [task.workerThreadId, task.reviewerThreadId].filter((threadId): threadId is ThreadId => {
            if (threadId === null) return false;
            const state = threads.get(threadId);
            return state?.kind === "live" && state.running;
          }),
    );
    const key = `stop:${project.id}:${project.updatedAt}`;
    if (busy.length > 0 && !sent.has(key)) {
      actions.push({ _tag: "Interrupt", key, threadIds: busy });
    }
    return { actions, leadItems };
  }

  if (project.state === "splitting") {
    const leadGone = lead === undefined || lead.kind === "missing";
    if (leadGone && !openServerAsk(null)) actions.push({ _tag: "StartLead" });
    if (quiet(lead) && project.leadThreadId !== null) {
      const redo = asks
        .filter(
          (ask) =>
            ask.kind === "split_approval" &&
            ask.status === "answered" &&
            ask.answer?.optionKey === "redo",
        )
        .at(-1);
      const nudges = sentWithPrefix(`split:${project.id}:`).length;
      if (nudges < SPLIT_NUDGES) {
        item(
          `split:${project.id}:${lead.latestRunId}`,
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
  }

  if (project.state === "splitting" || project.state === "running") {
    planAsks();
    const fallback = settings.plannerFallbackModel;
    if (quiet(lead) && lead.usageLimited && fallback !== null && !sameModel(lead.model, fallback)) {
      item(
        `fallback:${project.id}:${lead.latestRunId}`,
        "Your last turn stopped on your provider's usage limit. Continue where you stopped.",
      );
    }
  }

  if (project.state !== "running") return { actions, leadItems };

  for (const task of tasks) planTask(task);

  const live = tasks.filter((task) => task.state !== "cancelled");
  if (
    live.length > 0 &&
    live.every((task) => task.state === "done") &&
    tasks.every((task) => isFactoryTaskTerminal(task.state))
  ) {
    actions.push({ _tag: "FinishProject" });
  }
  return { actions, leadItems };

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
    const pullRequest = view.pullRequests?.get(task.id);
    const worker = task.workerThreadId === null ? undefined : threads.get(task.workerThreadId);
    const move = (to: FactoryTaskState, reason: string | null) =>
      actions.push({ _tag: "Move", task, to, reason });
    const route = workerRoute(task, settings, { attempts, verdicts });
    const noWorkerModel = () =>
      actions.push({
        _tag: "AskUser",
        task,
        title: `No worker model is set for ${task.title}`,
        body: "Pick worker models in the agent factory settings, then Retry.",
      });
    const continuation = (): WorkerContinuation => ({
      branch: worker?.kind === "live" ? worker.branch : null,
      result: task.result,
      reviews: reviewHistory(verdicts),
    });

    switch (task.state) {
      case "queued": {
        if (!dependenciesDone(task, tasks)) return;
        if (route === null) {
          noWorkerModel();
          return;
        }
        if (!mayStartWorker(task, running, settings)) return;
        running.push(task);
        actions.push({ _tag: "StartWorker", task, model: route, continuation: null });
        return;
      }
      case "working": {
        if (attempt === undefined || task.workerThreadId === null) return;
        if (worker === undefined || worker.kind === "missing") {
          actions.push({
            _tag: "RelaunchWorker",
            task,
            attempt,
            continuation: attempt.number > 1 ? previousContinuation(attempts, verdicts) : null,
          });
          return;
        }
        if (worker.kind === "deleted") {
          move("queued", "The worker's thread was deleted.");
          return;
        }
        const back = `back:${task.id}:${task.stateChangedAt}`;
        if (!sent.has(back)) {
          message(
            back,
            task.workerThreadId,
            `Your task ${quote(task.title)} came back to you${task.stateReason === null ? "." : `: ${task.stateReason}`}\nFix it, push to the same pull request, and submit again with \`factory_submit\`.`,
          );
          return;
        }
        const waitingOnLead = asks.some(
          (ask) => ask.status === "open" && ask.taskId === task.id && ask.askedBy.role === "worker",
        );
        if (!quiet(worker) || waitingOnLead) return;
        if (worker.usageLimited) {
          item(
            `limited:${task.id}:${worker.latestRunId}`,
            `The worker on ${quote(task.title)} (task \`${task.id}\`) stopped on its provider's usage limit. Requeue it for a fresh worker once the limit resets (\`factory_set_task_state\` \`queued\`), or ask the user.`,
          );
          return;
        }
        const prefix = `nudge:${task.id}:${attempt.number}:`;
        if (sentWithPrefix(prefix).length < WORKER_NUDGES) {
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
        if (pullRequest === undefined) return;
        if (pullRequest.state === "closed") {
          move("working", "The pull request was closed without merging.");
        } else if (pullRequest.checks === "failing") {
          move("working", `A required check failed: ${pullRequest.failingCheck ?? "unknown"}.`);
        } else if (pullRequest.checks === "passing" || pullRequest.state === "merged") {
          move("in_review", null);
        }
        return;
      }
      case "in_review":
      case "proving": {
        const stage = task.state === "in_review" ? "review" : "proof";
        if (task.reviewerThreadId === null) {
          const author =
            attempt?.workerModel?.model ?? task.modelRoute?.model ?? settings.workerModel?.model;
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
            model: route.model,
            stage,
            history: verdicts,
          });
          return;
        }
        const reviewer = threads.get(task.reviewerThreadId);
        if (reviewer === undefined || reviewer.kind === "missing") {
          actions.push({ _tag: "RelaunchReviewer", task, stage, history: verdicts });
          return;
        }
        if (reviewer.kind === "deleted") {
          move("review_inconclusive", "The reviewer's thread was deleted before its verdict.");
          return;
        }
        if (!quiet(reviewer)) return;
        const nudge = `nudge:${task.id}:${task.reviewerThreadId}:`;
        if (sentWithPrefix(nudge).length === 0) {
          message(
            `${nudge}${reviewer.latestRunId}`,
            task.reviewerThreadId,
            "Your turn ended without a verdict. Finish the check and record it with `factory_verdict` (approve, changes_requested or inconclusive).",
          );
        } else {
          move("review_inconclusive", "The reviewer stopped without a verdict.");
        }
        return;
      }
      case "changes_requested": {
        if (route === null) {
          noWorkerModel();
          return;
        }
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
        running.push(task);
        actions.push({ _tag: "StartWorker", task, model: route, continuation: continuation() });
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
            `merge:${task.id}:${task.stateChangedAt}`,
            `${quote(task.title)} passed review. Merge ${task.result.pullRequestUrl} (head ${task.result.headSha}) once its checks are green. The factory sees the merge and starts the after-merge proof. If the merge fails, send it back with \`factory_set_task_state\` \`working\` and the reason.`,
          );
        }
        if (pullRequest === undefined) return;
        if (pullRequest.state === "merged") {
          if (task.state === "awaiting_merge") move("merging", "Merged outside the factory.");
          move("proving", "Merged.");
        } else if (pullRequest.state === "closed") {
          move("working", "The pull request was closed without merging.");
        } else if (pullRequest.checks === "failing") {
          move("working", `A required check failed: ${pullRequest.failingCheck ?? "unknown"}.`);
        } else if (pullRequest.conflicts) {
          move("working", "The pull request conflicts with its base branch.");
        }
        return;
      }
      case "review_inconclusive": {
        item(
          `inconclusive:${task.id}:${task.stateChangedAt}`,
          `The check of ${quote(task.title)} (task \`${task.id}\`) was inconclusive: ${task.stateReason ?? "no reason given"}\nStart a fresh review (\`factory_set_task_state\` \`in_review\`) or proof check (\`proving\`), send it back (\`working\` with a note), or ask the user.`,
        );
        return;
      }
      case "failed": {
        if (task.stateReason === REVERT_REASON && task.result?.kind === "pull_request") {
          item(
            `revert:${task.id}:${task.stateChangedAt}`,
            `The after-merge proof of ${quote(task.title)} failed and the user chose to revert it. Propose one follow-up task with \`factory_propose_tasks\` that reverts ${task.result.pullRequestUrl} through its own pull request; don't revert it yourself.`,
          );
          return;
        }
        item(
          `failed:${task.id}:${task.stateChangedAt}`,
          `${quote(task.title)} (task \`${task.id}\`) failed: ${task.stateReason ?? "no reason given"}\nReopen it (\`factory_set_task_state\` \`queued\`), leave it failed, or ask the user whether it matters.`,
        );
        return;
      }
      case "needs_you": {
        if (asks.some((ask) => ask.taskId === task.id && ask.status === "open")) return;
        const resume = task.resumeState;
        const latest = asks
          .filter((ask) => ask.taskId === task.id && ask.updatedAt >= task.stateChangedAt)
          .at(-1);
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
          if (resume !== null)
            move(resume, `The user answered ${quote(latest.title)}: ${answerText(latest)}`);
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
};

/** What a relaunched later attempt continues from: the attempt before it. */
const previousContinuation = (
  attempts: ReadonlyArray<FactoryAttempt>,
  verdicts: ReadonlyArray<FactoryVerdict>,
): WorkerContinuation => {
  const previous = attempts.at(-2);
  return {
    branch: null,
    result: previous?.result ?? null,
    reviews: reviewHistory(verdicts),
  };
};
