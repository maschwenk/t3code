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
export const DEFAULT_WORKER_REJECTIONS_BEFORE_ESCALATION = 2;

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
 * Who reviews work by `authorModel`: the reviewer set for its family, else the one for `other`.
 * A reviewer of the author's own family, or any GPT model, is refused rather than used.
 */
export const reviewerRoute = (
  authorModel: string,
  reviewers: FactorySettings["reviewers"],
): ReviewerRoute => {
  const family = modelFamily(authorModel);
  const pick = reviewers[family] ?? reviewers.other;
  if (pick === null) return { _tag: "none", reason: "not_configured" };
  const pickFamily = modelFamily(pick.model);
  if (pickFamily === "gpt") return { _tag: "none", reason: "gpt_reviewer" };
  if (family !== "other" && pickFamily === family) return { _tag: "none", reason: "same_family" };
  return { _tag: "route", model: pick };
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

/** A task is ready to start when every task it depends on is done. */
export const dependenciesDone = (
  task: Pick<FactoryTask, "dependsOn">,
  siblings: ReadonlyArray<Pick<FactoryTask, "key" | "state">>,
): boolean =>
  task.dependsOn.every((key) => siblings.find((sibling) => sibling.key === key)?.state === "done");
