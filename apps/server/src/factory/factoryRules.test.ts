import { describe, expect, it } from "@effect/vitest";
import {
  FactoryAttemptId,
  FactorySettings,
  type FactoryTaskState,
  type ModelSelection,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  dependenciesDone,
  mayStartWorker,
  modelFamily,
  plannerRoute,
  reviewerRoute,
  sameModel,
  workerRoute,
} from "./factoryRules.ts";

const model = (instance: string, id: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model: id,
});

const flash = model("gateway", "deepseek-v4.1-flash");
const opus = model("claudeAgent", "claude-opus-5-5");
const neon = model("antigravity", "gemini-4-neon");
const astra = model("codex", "gpt-6.3-astra");

const settings = Schema.decodeSync(FactorySettings)({
  workerModel: flash,
  complexWorkerModel: opus,
  perfWorkerModel: neon,
  plannerModel: astra,
  plannerFallbackModel: opus,
  reviewers: { deepseek: opus, gemini: opus, gpt: opus, claude: neon, other: opus },
});

describe("modelFamily", () => {
  it("reads the family from the model id, past any provider prefix", () => {
    expect(modelFamily("claude-opus-5-5")).toBe("claude");
    expect(modelFamily("us.anthropic.claude-sonnet-5-5")).toBe("claude");
    expect(modelFamily("gemini-4-neon")).toBe("gemini");
    expect(modelFamily("openai/gpt-6.3-astra")).toBe("gpt");
    expect(modelFamily("DeepSeek-V4.1-Flash")).toBe("deepseek");
    expect(modelFamily("kimi-k3")).toBe("other");
    // A family name inside another word is not a prefix.
    expect(modelFamily("notclaude-1")).toBe("other");
  });
});

describe("workerRoute", () => {
  const attempt = (id: string, workerModel: ModelSelection) => ({
    id: FactoryAttemptId.make(id),
    workerModel,
  });
  const rejected = (attemptId: string) => ({
    attemptId: FactoryAttemptId.make(attemptId),
    stage: "review" as const,
    verdict: "changes_requested" as const,
  });

  it("sends performance work to the perf model and complex work to the complex model", () => {
    const none = { attempts: [], verdicts: [] };
    expect(workerRoute({ kind: "perf", complexity: "normal" }, settings, none)).toEqual(neon);
    expect(workerRoute({ kind: "feature", complexity: "complex" }, settings, none)).toEqual(opus);
    expect(workerRoute({ kind: "bug_fix", complexity: "normal" }, settings, none)).toEqual(flash);
  });

  it("moves a task to the complex model after two rejections on the default worker", () => {
    const task = { kind: "feature" as const, complexity: "normal" as const };
    const once = { attempts: [attempt("a1", flash)], verdicts: [rejected("a1")] };
    expect(workerRoute(task, settings, once)).toEqual(flash);
    const twice = { attempts: [attempt("a1", flash)], verdicts: [rejected("a1"), rejected("a1")] };
    expect(workerRoute(task, settings, twice)).toEqual(opus);
  });

  it("counts only review rejections of attempts that ran on the default worker", () => {
    const task = { kind: "feature" as const, complexity: "normal" as const };
    const history = {
      attempts: [attempt("a1", flash), attempt("a2", opus)],
      verdicts: [
        rejected("a1"),
        rejected("a2"),
        { ...rejected("a1"), stage: "proof" as const },
        { ...rejected("a1"), verdict: "inconclusive" as const },
      ],
    };
    expect(workerRoute(task, settings, history)).toEqual(flash);
  });

  it("falls back to the default worker when a special route is unset", () => {
    const bare = { ...settings, complexWorkerModel: null, perfWorkerModel: null };
    const none = { attempts: [], verdicts: [] };
    expect(workerRoute({ kind: "perf", complexity: "complex" }, bare, none)).toEqual(flash);
    expect(workerRoute({ kind: "other", complexity: "complex" }, bare, none)).toEqual(flash);
  });
});

describe("reviewerRoute", () => {
  it("picks a reviewer from another family for each author", () => {
    expect(reviewerRoute(flash.model, settings.reviewers)).toEqual({ _tag: "route", model: opus });
    expect(reviewerRoute(neon.model, settings.reviewers)).toEqual({ _tag: "route", model: opus });
    expect(reviewerRoute(astra.model, settings.reviewers)).toEqual({ _tag: "route", model: opus });
    expect(reviewerRoute(opus.model, settings.reviewers)).toEqual({ _tag: "route", model: neon });
    expect(reviewerRoute("kimi-k3", settings.reviewers)).toEqual({ _tag: "route", model: opus });
  });

  it("refuses a reviewer of the author's family, a GPT reviewer, and a missing one", () => {
    const sameFamily = { ...settings.reviewers, claude: opus };
    expect(reviewerRoute(opus.model, sameFamily)).toEqual({ _tag: "none", reason: "same_family" });
    const gpt = { ...settings.reviewers, deepseek: astra };
    expect(reviewerRoute(flash.model, gpt)).toEqual({ _tag: "none", reason: "gpt_reviewer" });
    const empty = { claude: null, gemini: null, gpt: null, deepseek: null, other: null };
    expect(reviewerRoute(flash.model, empty)).toEqual({ _tag: "none", reason: "not_configured" });
    // An unset family falls back to `other`.
    expect(reviewerRoute(flash.model, { ...empty, other: neon })).toEqual({
      _tag: "route",
      model: neon,
    });
  });

  it("never lets a model of an unknown family review its own work", () => {
    const kimi = model("gateway", "kimi-k3");
    expect(reviewerRoute("kimi-k3", { ...settings.reviewers, other: kimi })).toEqual({
      _tag: "none",
      reason: "same_family",
    });
    expect(reviewerRoute("Kimi-K3", { ...settings.reviewers, other: kimi })).toEqual({
      _tag: "none",
      reason: "same_family",
    });
    expect(reviewerRoute("qwen-4", { ...settings.reviewers, other: kimi })).toEqual({
      _tag: "route",
      model: kimi,
    });
  });
});

describe("plannerRoute", () => {
  it("uses the fallback only while the planner's provider is limited", () => {
    expect(plannerRoute(settings, false)).toEqual(astra);
    expect(plannerRoute(settings, true)).toEqual(opus);
    expect(plannerRoute({ ...settings, plannerFallbackModel: null }, true)).toEqual(astra);
  });
});

describe("mayStartWorker", () => {
  const caps = { maxWorkers: 3, maxPerfWorkers: 1 };
  const running = (kinds: ReadonlyArray<"perf" | "feature">) => kinds.map((kind) => ({ kind }));

  it("stops at the total cap", () => {
    expect(mayStartWorker({ kind: "feature" }, running(["feature", "feature"]), caps)).toBe(true);
    expect(
      mayStartWorker({ kind: "feature" }, running(["feature", "feature", "feature"]), caps),
    ).toBe(false);
  });

  it("stops performance work at the performance cap but lets other work through", () => {
    expect(mayStartWorker({ kind: "perf" }, running(["feature"]), caps)).toBe(true);
    expect(mayStartWorker({ kind: "perf" }, running(["perf"]), caps)).toBe(false);
    expect(mayStartWorker({ kind: "feature" }, running(["perf"]), caps)).toBe(true);
  });
});

describe("dependenciesDone", () => {
  it("waits until every task it depends on is done", () => {
    const siblings = (state: FactoryTaskState) => [
      { key: "schema", state: "done" as const },
      { key: "api", state },
    ];
    expect(dependenciesDone({ dependsOn: ["schema", "api"] }, siblings("approved"))).toBe(false);
    expect(dependenciesDone({ dependsOn: ["schema", "api"] }, siblings("done"))).toBe(true);
    expect(dependenciesDone({ dependsOn: [] }, [])).toBe(true);
  });

  it("counts the done task when a replaced proposal shares its key", () => {
    const siblings = [
      { key: "schema", state: "cancelled" as const },
      { key: "schema", state: "done" as const },
    ];
    expect(dependenciesDone({ dependsOn: ["schema"] }, siblings)).toBe(true);
  });
});

describe("sameModel", () => {
  it("compares the provider instance and the model id", () => {
    expect(sameModel(flash, model("gateway", "deepseek-v4.1-flash"))).toBe(true);
    expect(sameModel(flash, model("other", "deepseek-v4.1-flash"))).toBe(false);
    expect(sameModel(flash, null)).toBe(false);
  });
});
