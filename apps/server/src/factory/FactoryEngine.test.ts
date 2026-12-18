import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  type FactoryProjectId,
  type FactorySettings,
  type FactoryTask,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  type PullRequestCheck,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import { Factory } from "./Factory.ts";
import * as FactoryEngine from "./FactoryEngine.ts";
import { type FakeAgents, makeFakeAgents } from "./factoryEngine.testkit.ts";
import { gatingChecks } from "./FactoryEngineLive.ts";
import * as FactoryLive from "./FactoryLive.ts";
import { modelFamily } from "./factoryRules.ts";
import * as FactoryStore from "./FactoryStore.ts";

const model = (instance: string, id: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model: id,
});
const astra = model("codex", "gpt-6.3-astra");
const opus = model("claudeAgent", "claude-opus-5-5");
const flash = model("gateway", "deepseek-v4.1-flash");
const neon = model("antigravity", "gemini-4-neon");

const REPO = ProjectId.make("project:repo");

const SETTINGS = {
  enabled: true,
  plannerModel: astra,
  plannerFallbackModel: opus,
  workerModel: flash,
  complexWorkerModel: opus,
  perfWorkerModel: neon,
  reviewers: { claude: neon, gemini: opus, gpt: opus, deepseek: opus, other: opus },
};

const layerFor = (
  agents: FakeAgents,
  options: {
    readonly filename?: string;
    readonly settings?: Partial<FactorySettings>;
  } = {},
) =>
  FactoryEngine.layer.pipe(
    Layer.provideMerge(FactoryLive.layer),
    Layer.provideMerge(FactoryStore.layer),
    Layer.provide(
      Layer.mergeAll(
        agents.layer,
        ServerSettings.ServerSettingsService.layerTest({
          factory: { ...SETTINGS, ...options.settings },
        }),
        NodeCrypto.layerSecureRandom,
        NodeServices.layer,
      ),
    ),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: options.filename ?? ":memory:" })),
  );

const taskByKey = Effect.fn("test.taskByKey")(function* (projectId: FactoryProjectId, key: string) {
  const tasks = yield* (yield* Factory).listTasks(projectId);
  const task = tasks.find((entry) => entry.key === key);
  if (task === undefined) return yield* Effect.die(`No task ${key}`);
  return task;
});

/**
 * A pass a little later: agents take turns between passes, so no task enters a state twice in
 * the same millisecond, which the engine's keys rely on.
 */
const pass = Effect.fn("test.pass")(function* (pullRequests = false) {
  yield* TestClock.adjust("1 second");
  return yield* (yield* FactoryEngine.FactoryEngine).pass({ pullRequests });
});

/** A project whose lead proposed `tasks` and whose split the user answered with `answer`. */
const approvedProject = Effect.fn("test.approvedProject")(function* (
  agents: FakeAgents,
  tasks: ReadonlyArray<{
    readonly key: string;
    readonly kind?: FactoryTask["kind"];
    readonly dependsOn?: ReadonlyArray<string>;
  }>,
  answer: "start" | "start_full_stop" = "start",
) {
  const factory = yield* Factory;
  const created = yield* factory.createProject({
    document: { kind: "url", location: "https://docs.example.test/design" },
    projectId: REPO,
  });
  yield* pass();
  const lead = (yield* factory.getProject(created.id)).leadThreadId;
  assert.isNotNull(lead);
  const split = yield* factory.proposeTasks(
    { threadId: lead },
    {
      tasks: tasks.map((task) => ({
        key: task.key,
        title: `Do ${task.key}`,
        kind: task.kind ?? "feature",
        complexity: "normal" as const,
        brief: `Brief for ${task.key}.`,
        ...(task.dependsOn === undefined ? {} : { dependsOn: task.dependsOn }),
      })),
    },
  );
  agents.endTurn(lead);
  yield* pass();
  yield* factory.answerAsk({ askId: split.askId, optionKey: answer });
  yield* pass();
  return { projectId: created.id, lead };
});

/** The task's worker submits `pr`; its checks go green and a reviewer is started. */
const submitGreen = Effect.fn("test.submitGreen")(function* (
  agents: FakeAgents,
  projectId: FactoryProjectId,
  key: string,
  pr: string,
  head: string,
) {
  const factory = yield* Factory;
  const task = yield* taskByKey(projectId, key);
  assert.isNotNull(task.workerThreadId);
  yield* factory.submitResult(
    { threadId: task.workerThreadId },
    { pullRequestUrl: pr, headSha: head, summary: `Did ${key}. Prove it by loading /${key}.` },
  );
  agents.endTurn(task.workerThreadId);
  agents.setPullRequest(pr, { checks: "passing" });
  yield* pass(true);
  return yield* taskByKey(projectId, key);
});

const verdict = Effect.fn("test.verdict")(function* (
  agents: FakeAgents,
  projectId: FactoryProjectId,
  key: string,
  value: "approve" | "changes_requested",
  reasons: string,
) {
  const factory = yield* Factory;
  const task = yield* taskByKey(projectId, key);
  assert.isNotNull(task.reviewerThreadId);
  yield* factory.recordVerdict({ threadId: task.reviewerThreadId }, { verdict: value, reasons });
  agents.endTurn(task.reviewerThreadId);
  yield* pass();
  return yield* taskByKey(projectId, key);
});

/** Merged on the forge; the proof checker approves; the task is done. */
const mergeAndProve = Effect.fn("test.mergeAndProve")(function* (
  agents: FakeAgents,
  projectId: FactoryProjectId,
  key: string,
  pr: string,
) {
  agents.setPullRequest(pr, { state: "merged", checks: "passing" });
  yield* pass(true);
  const proving = yield* taskByKey(projectId, key);
  expect(proving.state).toBe("proving");
  return yield* verdict(agents, projectId, key, "approve", "Loaded it; it works.");
});

const reviewerThreads = (agents: FakeAgents) =>
  [...agents.threads.values()].filter(
    (thread) => thread.title.startsWith("Review:") || thread.title.startsWith("Proof:"),
  );

describe("FactoryEngine", () => {
  it.effect(
    "runs a full-send project from the document to done, moving a twice-rejected task to the stronger worker",
    () => {
      const agents = makeFakeAgents();
      return Effect.gen(function* () {
        const factory = yield* Factory;
        const { projectId, lead } = yield* approvedProject(agents, [
          { key: "api" },
          { key: "ui", dependsOn: ["api"] },
          { key: "speed", kind: "perf" },
        ]);

        const leadThread = agents.thread(lead);
        expect([leadThread.model, leadThread.workspace]).toEqual([astra, { kind: "checkout" }]);
        expect(leadThread.prompt).toContain("https://docs.example.test/design");

        // Approval queued all three; `ui` waits for `api`, and perf work goes to its own model.
        const api = yield* taskByKey(projectId, "api");
        const speed = yield* taskByKey(projectId, "speed");
        expect((yield* taskByKey(projectId, "ui")).state).toBe("queued");
        expect([api.state, agents.thread(api.workerThreadId).model]).toEqual(["working", flash]);
        expect(agents.thread(api.workerThreadId).workspace).toEqual({
          kind: "worktree",
          baseRef: null,
        });
        expect(agents.thread(api.workerThreadId).prompt).toContain("Brief for api.");
        expect(agents.thread(speed.workerThreadId).model).toEqual(neon);

        // A red required check goes back to the worker by name, before any reviewer starts.
        const pr = "https://git.example.test/repo/pull/1";
        yield* factory.submitResult(
          { threadId: api.workerThreadId! },
          { pullRequestUrl: pr, headSha: "a1", summary: "Did api." },
        );
        agents.endTurn(api.workerThreadId);
        agents.setPullRequest(pr, { checks: "failing", failingCheck: "lint" });
        yield* pass(true);
        expect((yield* taskByKey(projectId, "api")).state).toBe("working");
        expect(agents.thread(api.workerThreadId).messages.at(-1)?.text).toContain("lint");
        expect(reviewerThreads(agents)).toEqual([]);

        // Green checks start a reviewer of another family, at the submitted head.
        let task = yield* submitGreen(agents, projectId, "api", pr, "a2");
        expect(task.state).toBe("in_review");
        const firstReviewer = agents.thread(task.reviewerThreadId);
        expect([firstReviewer.model, firstReviewer.workspace]).toEqual([
          opus,
          { kind: "worktree", baseRef: "a2" },
        ]);

        // First rejection: the same worker gets the reasons.
        task = yield* verdict(
          agents,
          projectId,
          "api",
          "changes_requested",
          "Handle an empty list.",
        );
        expect([task.state, task.workerThreadId]).toEqual(["working", api.workerThreadId]);
        expect(agents.thread(api.workerThreadId).messages.at(-1)?.text).toContain(
          "Handle an empty list.",
        );

        // Second rejection on the default worker: a new worker on the complex route continues
        // from the first one's branch with the review history.
        yield* submitGreen(agents, projectId, "api", pr, "a3");
        task = yield* verdict(agents, projectId, "api", "changes_requested", "Add a test for it.");
        expect(task.state).toBe("working");
        expect(task.workerThreadId).not.toBe(api.workerThreadId);
        const second = agents.thread(task.workerThreadId);
        expect([second.model, second.workspace]).toEqual([
          opus,
          { kind: "worktree", baseRef: `branch/${api.workerThreadId}` },
        ]);
        expect(second.prompt).toContain("Handle an empty list.");
        expect(second.prompt).toContain("Add a test for it.");
        expect(second.prompt).toContain(pr);

        // Claude's work is reviewed by Gemini; approval on a full-send project goes to merging.
        task = yield* submitGreen(agents, projectId, "api", pr, "a4");
        expect(agents.thread(task.reviewerThreadId).model).toEqual(neon);
        task = yield* verdict(agents, projectId, "api", "approve", "Done and proven.");
        expect(task.state).toBe("merging");

        // A worker's question and the merge reach the lead together, in one message.
        const question = yield* factory.askLead(
          { threadId: speed.workerThreadId! },
          { question: "Which benchmark counts?" },
        );
        yield* pass();
        const before = leadThread.messages.length;
        // Nothing reaches the lead while its turn runs.
        leadThread.running = true;
        expect(yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId)).toEqual([]);
        agents.endTurn(lead);
        const delivered = yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId);
        expect(delivered.map((entry) => entry.key.split(":")[0])).toEqual(["question", "merge"]);
        expect(leadThread.messages.length).toBe(before + 1);
        expect(leadThread.messages.at(-1)?.text).toContain("Which benchmark counts?");
        expect(leadThread.messages.at(-1)?.text).toContain(pr);
        // Delivered items are not sent again.
        agents.endTurn(lead);
        expect(yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId)).toEqual([]);

        // The lead's answer goes to the worker that asked.
        yield* factory.leadAnswer({ threadId: lead }, { askId: question.id, answer: "bench:api" });
        yield* pass();
        expect(agents.thread(speed.workerThreadId).messages.at(-1)?.text).toContain("bench:api");

        // The lead merges; the factory sees it, a proof checker approves, and `ui` can start.
        task = yield* mergeAndProve(agents, projectId, "api", pr);
        expect(task.state).toBe("done");
        expect((yield* taskByKey(projectId, "ui")).state).toBe("working");

        for (const [key, url] of [
          ["speed", "https://git.example.test/repo/pull/2"],
          ["ui", "https://git.example.test/repo/pull/3"],
        ] as const) {
          yield* submitGreen(agents, projectId, key, url, `${key}-head`);
          expect((yield* verdict(agents, projectId, key, "approve", "Good.")).state).toBe(
            "merging",
          );
          expect((yield* mergeAndProve(agents, projectId, key, url)).state).toBe("done");
        }

        expect((yield* factory.getProject(projectId)).state).toBe("done");
        // No reviewer was a GPT model or of its author's family.
        expect(
          reviewerThreads(agents).map((thread) => modelFamily(thread.model.model)),
        ).not.toContain("gpt");
      }).pipe(Effect.provide(layerFor(agents)));
    },
  );

  it.effect("waits for the user's merge on a full-stop project", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, lead } = yield* approvedProject(
        agents,
        [{ key: "only" }],
        "start_full_stop",
      );
      const pr = "https://git.example.test/repo/pull/9";
      yield* submitGreen(agents, projectId, "only", pr, "h1");
      const approved = yield* verdict(agents, projectId, "only", "approve", "Good.");
      expect(approved.state).toBe("awaiting_merge");

      // Nothing merges and the lead is not woken until the user says merge.
      agents.endTurn(lead);
      expect(yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId)).toEqual([]);
      const card = (yield* factory.snapshot).asks.find(
        (ask) => ask.kind === "merge" && ask.status === "open",
      );
      assert.isDefined(card);
      yield* factory.answerAsk({ askId: card.id, optionKey: "merge" });
      yield* pass();
      expect((yield* taskByKey(projectId, "only")).state).toBe("merging");
      const delivered = yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId);
      expect(delivered.map((entry) => entry.key.split(":")[0])).toEqual(["merge"]);

      expect((yield* mergeAndProve(agents, projectId, "only", pr)).state).toBe("done");
      expect((yield* factory.getProject(projectId)).state).toBe("done");
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("picks up where it stopped after a restart, without starting or sending twice", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-engine-" });
      const filename = `${folder}/state.sqlite`;

      const before = yield* Effect.gen(function* () {
        const factory = yield* Factory;
        const { projectId, lead } = yield* approvedProject(agents, [
          { key: "one" },
          { key: "two" },
        ]);
        const one = yield* taskByKey(projectId, "one");
        yield* submitGreen(agents, projectId, "one", "https://git.example.test/r/pull/1", "x1");
        yield* verdict(agents, projectId, "one", "changes_requested", "Rename it.");
        // The server stops after recording a worker for `two` but before its thread started.
        const two = yield* taskByKey(projectId, "two");
        agents.threads.delete(two.workerThreadId!);
        agents.endTurn(lead);
        return {
          projectId,
          lead,
          one,
          two,
          projectTasks: yield* factory.listTasks(projectId),
        };
      }).pipe(Effect.provide(layerFor(agents, { filename })));

      const startsBefore = agents.startCalls.length;
      const messagesBefore = agents.thread(before.one.workerThreadId).messages.length;

      yield* Effect.gen(function* () {
        const factory = yield* Factory;
        yield* pass(true);
        // The lost worker starts again under the same thread id; nothing else starts.
        expect(agents.startCalls.slice(startsBefore)).toEqual([before.two.workerThreadId]);
        expect(agents.thread(before.two.workerThreadId).prompt).toContain("Brief for two.");
        // The rework message went out before the restart and is not sent again.
        expect(agents.thread(before.one.workerThreadId).messages.length).toBe(messagesBefore);

        // Roles survived, so the flow continues to the end.
        for (const [key, url] of [
          ["one", "https://git.example.test/r/pull/1"],
          ["two", "https://git.example.test/r/pull/2"],
        ] as const) {
          yield* submitGreen(agents, before.projectId, key, url, `${key}-2`);
          yield* verdict(agents, before.projectId, key, "approve", "Good.");
          yield* mergeAndProve(agents, before.projectId, key, url);
        }
        expect((yield* factory.getProject(before.projectId)).state).toBe("done");
      }).pipe(Effect.provide(layerFor(agents, { filename })));
    }).pipe(Effect.provide(NodeServices.layer));
  });

  it.effect("wakes a busy lead once, with everything that arrived during its turn", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }, { key: "b" }]);
      const leadThread = agents.thread(lead);
      // The lead is mid-turn when two workers ask, each a separate factory change.
      leadThread.running = true;
      const before = leadThread.messages.length;
      for (const key of ["a", "b"]) {
        const task = yield* taskByKey(projectId, key);
        yield* factory.askLead(
          { threadId: task.workerThreadId! },
          { question: `Question from ${key}?` },
        );
      }
      agents.endTurn(lead);
      yield* agents.awaitMessages(lead, before + 1);
      expect(leadThread.messages.length).toBe(before + 1);
      expect(leadThread.messages.at(-1)?.text).toContain("Question from a?");
      expect(leadThread.messages.at(-1)?.text).toContain("Question from b?");
    }).pipe(
      Effect.provide(
        FactoryEngine.makeLoop({
          batchWindow: Duration.zero,
          pullRequestInterval: Duration.hours(1),
        }).pipe(Layer.provideMerge(layerFor(agents)), Layer.provide(agents.layer)),
      ),
    );
  });

  it.effect("starts workers only under the total and performance caps, across projects", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const states = (projectId: FactoryProjectId) =>
        factory
          .listTasks(projectId)
          .pipe(Effect.map((tasks) => tasks.map((task) => [task.key, task.state])));
      const first = yield* approvedProject(agents, [
        { key: "p1", kind: "perf" },
        { key: "p2", kind: "perf" },
        { key: "f1" },
        { key: "f2" },
      ]);
      // maxWorkers 3 and maxPerfWorkers 1: one perf task waits, then the next feature fills up.
      expect(yield* states(first.projectId)).toEqual([
        ["p1", "working"],
        ["p2", "queued"],
        ["f1", "working"],
        ["f2", "working"],
      ]);
      // The caps count every project's workers, so a second project waits for a free slot.
      const second = yield* approvedProject(agents, [{ key: "g1" }]);
      expect(yield* states(second.projectId)).toEqual([["g1", "queued"]]);
      const f1 = yield* taskByKey(first.projectId, "f1");
      yield* factory.setTaskState({ taskId: f1.id, action: "cancel" });
      yield* pass();
      expect(yield* states(second.projectId)).toEqual([["g1", "working"]]);
    }).pipe(Effect.provide(layerFor(agents, { settings: { maxWorkers: 3, maxPerfWorkers: 1 } })));
  });
});

describe("gatingChecks", () => {
  const check = (name: string, status: PullRequestCheck["status"], required?: boolean) => ({
    name,
    status,
    description: null,
    url: null,
    ...(required === undefined ? {} : { required }),
  });

  it("gates on the required checks when the host marks any, else on all of them", () => {
    // An optional check failing does not hold back a PR whose required checks pass.
    expect(
      gatingChecks([check("build", "success", true), check("flaky-e2e", "failure", false)]),
    ).toEqual({ checks: "passing", failingCheck: null });
    expect(gatingChecks([check("build", "pending", true), check("lint", "success")])).toEqual({
      checks: "pending",
      failingCheck: null,
    });
    expect(gatingChecks([check("build", "success"), check("lint", "failure")])).toEqual({
      checks: "failing",
      failingCheck: "lint",
    });
    expect(gatingChecks([])).toEqual({ checks: "passing", failingCheck: null });
  });
});
