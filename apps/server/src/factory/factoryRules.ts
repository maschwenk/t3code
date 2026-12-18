import type {
  FactoryAttempt,
  FactorySettings,
  FactoryTask,
  FactoryVerdict,
  ModelFamily,
  ModelSelection,
} from "@t3tools/contracts";

const FAMILY_PATTERN = /(?:^|[./])(claude|gemini|gpt|deepseek)-/;

/** The family a model id belongs to, read from its prefix; a provider prefix such as `openai/` is skipped. */
export const modelFamily = (model: string): ModelFamily => {
  const match = FAMILY_PATTERN.exec(model.toLowerCase());
  return (match?.[1] as ModelFamily | undefined) ?? "other";
};

export const sameModel = (a: ModelSelection | null, b: ModelSelection | null): boolean =>
  a !== null && b !== null && a.instanceId === b.instanceId && a.model === b.model;

/** Reviews on the default worker model that asked for changes before a task moves to the complex model. */
const DEFAULT_WORKER_REJECTIONS_BEFORE_ESCALATION = 2;

type WorkerRouteSettings = Pick<
  FactorySettings,
  "workerModel" | "complexWorkerModel" | "perfWorkerModel"
>;

/**
 * The worker model for a task's next attempt. Performance tasks use the perf model and complex
 * tasks the complex model; any other task moves to the complex model once reviews of attempts on
 * the default worker asked for changes twice. A missing route falls back to the default worker.
 */
export const workerRoute = (
  task: Pick<FactoryTask, "kind" | "complexity">,
  settings: WorkerRouteSettings,
  history: {
    readonly attempts: ReadonlyArray<Pick<FactoryAttempt, "id" | "workerModel">>;
    readonly verdicts: ReadonlyArray<Pick<FactoryVerdict, "attemptId" | "stage" | "verdict">>;
  },
): ModelSelection | null => {
  if (task.kind === "perf") return settings.perfWorkerModel ?? settings.workerModel;
  if (task.complexity === "complex") return settings.complexWorkerModel ?? settings.workerModel;
  if (escalated(settings, history)) return settings.complexWorkerModel ?? settings.workerModel;
  return settings.workerModel;
};

const escalated = (
  settings: WorkerRouteSettings,
  history: Parameters<typeof workerRoute>[2],
): boolean => {
  const onDefault = new Set(
    history.attempts
      .filter((attempt) => sameModel(attempt.workerModel, settings.workerModel))
      .map((attempt) => attempt.id),
  );
  const rejectedOnDefault = history.verdicts.filter(
    (verdict) =>
      verdict.stage === "review" &&
      verdict.verdict === "changes_requested" &&
      verdict.attemptId !== null &&
      onDefault.has(verdict.attemptId),
  ).length;
  return rejectedOnDefault >= DEFAULT_WORKER_REJECTIONS_BEFORE_ESCALATION;
};

export type ReviewerRoute =
  | { readonly _tag: "route"; readonly model: ModelSelection }
  | {
      readonly _tag: "none";
      /** `not_configured`: no reviewer for that family or `other`; the others name a refused pick. */
      readonly reason: "not_configured" | "same_family" | "gpt_reviewer";
    };

/**
 * Why `reviewerModel` may not judge work by `authorModel`, or null when it may: no GPT model
 * reviews, nor one of the author's family. Unknown families only refuse the same model.
 */
export const reviewerRefusal = (
  authorModel: string | null,
  reviewerModel: string,
): "gpt_reviewer" | "same_family" | null => {
  const reviewerFamily = modelFamily(reviewerModel);
  if (reviewerFamily === "gpt") return "gpt_reviewer";
  if (authorModel === null) return null;
  const authorFamily = modelFamily(authorModel);
  if (authorFamily !== "other") return reviewerFamily === authorFamily ? "same_family" : null;
  return reviewerModel.toLowerCase() === authorModel.toLowerCase() ? "same_family" : null;
};

/**
 * Who reviews work by `authorModel`: the reviewer set for its family, else the one for `other`.
 * A pick `reviewerRefusal` refuses is reported rather than used.
 */
export const reviewerRoute = (
  authorModel: string,
  reviewers: FactorySettings["reviewers"],
): ReviewerRoute => {
  const pick = reviewers[modelFamily(authorModel)] ?? reviewers.other;
  if (pick === null) return { _tag: "none", reason: "not_configured" };
  const refusal = reviewerRefusal(authorModel, pick.model);
  return refusal === null ? { _tag: "route", model: pick } : { _tag: "none", reason: refusal };
};

/** The planner, or its fallback while the planner's provider reports a usage limit. */
export const plannerRoute = (
  settings: Pick<FactorySettings, "plannerModel" | "plannerFallbackModel">,
  plannerLimited: boolean,
): ModelSelection | null =>
  plannerLimited && settings.plannerFallbackModel !== null
    ? settings.plannerFallbackModel
    : settings.plannerModel;

/**
 * Whether one more worker may start now: under the total cap, and for a performance task under
 * the performance cap too. `running` are the tasks whose workers are working now.
 */
export const mayStartWorker = (
  next: Pick<FactoryTask, "kind">,
  running: ReadonlyArray<Pick<FactoryTask, "kind">>,
  caps: Pick<FactorySettings, "maxWorkers" | "maxPerfWorkers">,
): boolean => {
  if (running.length >= caps.maxWorkers) return false;
  if (next.kind !== "perf") return true;
  return running.filter((task) => task.kind === "perf").length < caps.maxPerfWorkers;
};

/**
 * A task is ready to start when every task it depends on is done. A key can name a cancelled
 * proposal a later split replaced too, so any done task with the key counts.
 */
export const dependenciesDone = (
  task: Pick<FactoryTask, "dependsOn">,
  siblings: ReadonlyArray<Pick<FactoryTask, "key" | "state">>,
): boolean =>
  task.dependsOn.every((key) =>
    siblings.some((sibling) => sibling.key === key && sibling.state === "done"),
  );
