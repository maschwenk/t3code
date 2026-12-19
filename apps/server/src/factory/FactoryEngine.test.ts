import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  type FactoryProjectId,
  type FactorySettings,
  type FactoryTask,
  isFactoryThreadId,
  type ModelSelection,
  modelFamily,
  ProjectId,
  ProviderInstanceId,
  type PullRequestCheck,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { factoryCardOf } from "../ceoMode/factoryCards.ts";
import * as ServerSettings from "../serverSettings.ts";
import { Factory } from "./Factory.ts";
import * as FactoryEngine from "./FactoryEngine.ts";
import { type FakeAgents, makeFakeAgents } from "./factoryEngine.testkit.ts";
import type { FactoryPullRequestStatus } from "./factoryPlan.ts";
import { gatingChecks } from "./FactoryEngineLive.ts";
import * as FactoryLive from "./FactoryLive.ts";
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

/** Test settings whose changes stream out, as the real service's do. */
const layerSettings = (factory: Partial<FactorySettings>) =>
  Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<ServerSettingsValue>();
      return ServerSettings.ServerSettingsService.of({
        ...base,
        updateSettings: (patch) =>
          base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        streamChanges: Stream.fromPubSub(changes),
      });
    }),
  ).pipe(
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({ factory: { ...SETTINGS, ...factory } }),
    ),
  );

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
    Layer.provideMerge(
      Layer.mergeAll(
        agents.layer,
        layerSettings(options.settings ?? {}),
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

/** Lets the engine's loop run a little test time at a time, until `done` holds or 2 s pass. */
const until = Effect.fn("test.until")(function* (done: () => boolean) {
  for (let step = 0; step < 200 && !done(); step += 1) yield* TestClock.adjust("10 millis");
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
  assert.isNotNull(split.askId);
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
  agents.setPullRequest(pr, {
    checks: "passing",
    headBranch: branchOf(task.workerThreadId),
    headSha: head,
  });
  yield* pass(true);
  return yield* taskByKey(projectId, key);
});

/** The branch the fake gives a thread's worktree. */
const branchOf = (threadId: string | null) => `branch/${threadId}`;

/** A merge commit for `key`, in the hex form hosts report. */
const mergeShaOf = (key: string) =>
  [...key]
    .map((char) => char.charCodeAt(0).toString(16))
    .join("")
    .padEnd(12, "0");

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
  const merging = yield* taskByKey(projectId, key);
  agents.setPullRequest(pr, {
    state: "merged",
    checks: "passing",
    headBranch: branchOf(merging.workerThreadId),
    headSha: merging.result?.kind === "pull_request" ? merging.result.headSha : null,
    mergeCommitSha: mergeShaOf(key),
  });
  yield* pass(true);
  const proving = yield* taskByKey(projectId, key);
  expect([proving.state, proving.mergeSha]).toEqual(["proving", mergeShaOf(key)]);
  // The proof checker works at the merge commit itself.
  expect(agents.thread(proving.reviewerThreadId).workspace).toEqual({
    kind: "commit",
    sha: mergeShaOf(key),
  });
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
        agents.setPullRequest(pr, {
          checks: "failing",
          failingCheck: "lint",
          headBranch: branchOf(api.workerThreadId),
          headSha: "a1",
        });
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
          { kind: "commit", sha: "a2" },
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
        // CTO mode leaves the factory's threads to its cards; it knows them by name.
        expect([...agents.threads.keys()].filter((id) => !isFactoryThreadId(id))).toEqual([]);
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

  it.effect("picks up waiting work as soon as the factory is switched back on", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const settings = yield* ServerSettings.ServerSettingsService;
      const created = yield* factory.createProject({
        document: { kind: "url", location: "https://docs.example.test/design" },
        projectId: REPO,
      });
      yield* until(() => agents.startCalls.length === 1);
      const lead = (yield* factory.getProject(created.id)).leadThreadId;
      assert.isNotNull(lead);

      // Switched off, the factory starts nothing; here the lead's thread goes missing meanwhile.
      yield* settings.updateSettings({ factory: { enabled: false } });
      agents.threads.delete(lead);
      yield* until(() => agents.startCalls.length > 1);
      expect(agents.startCalls).toEqual([lead]);

      // Switched on, it starts the lead again right away, not at the next hourly read.
      yield* settings.updateSettings({ factory: { enabled: true } });
      yield* until(() => agents.startCalls.length > 1);
      expect(agents.startCalls).toEqual([lead, lead]);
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
  });

  it("never counts checks it cannot see as passing", () => {
    // No checks at all is its own answer, which the engine waits out before review.
    expect(gatingChecks([])).toEqual({ checks: "none", failingCheck: null });
    // A check the host could not list stands for runs awaiting approval.
    expect(
      gatingChecks([
        check("build", "success", true),
        { ...check("Workflows awaiting approval", "action-required"), placeholder: true },
      ]),
    ).toEqual({ checks: "pending", failingCheck: null });
    expect(gatingChecks([check("build", "success")], 2)).toEqual({
      checks: "pending",
      failingCheck: null,
    });
  });
});

const PR = "https://git.example.test/repo/pull/5";

const openAsks = Effect.fn("test.openAsks")(function* (projectId: FactoryProjectId) {
  const snapshot = yield* (yield* Factory).snapshot;
  return snapshot.asks.filter((ask) => ask.projectId === projectId && ask.status === "open");
});

describe("FactoryEngine recovery", () => {
  it.effect("replaces a reviewer that stops without a verdict, then asks the user", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId } = yield* approvedProject(agents, [{ key: "a" }]);
      let task = yield* submitGreen(agents, projectId, "a", PR, "h1");
      const first = task.reviewerThreadId;
      // A quiet reviewer is reminded once.
      agents.endTurn(first);
      yield* pass();
      expect(agents.thread(first).messages.at(-1)?.text).toContain("factory_verdict");
      // Quiet again: a fresh reviewer on a thread of its own takes over, and the first retires.
      agents.endTurn(first);
      yield* pass();
      task = yield* taskByKey(projectId, "a");
      const second = task.reviewerThreadId;
      expect([task.state, second === first, agents.thread(first).retired]).toEqual([
        "in_review",
        false,
        true,
      ]);
      // The replacement is deleted too: the user decides, and Retry starts a fresh review.
      agents.thread(second).deleted = true;
      yield* pass();
      task = yield* taskByKey(projectId, "a");
      expect(task.state).toBe("needs_you");
      const card = (yield* openAsks(projectId)).find((ask) => ask.taskId === task.id);
      assert.isDefined(card);
      expect(card.title).toContain("stopped without a verdict");
      // A typed answer counts as Retry, as on every card the engine raises.
      yield* factory.answerAsk({ askId: card.id, text: "Try once more." });
      yield* pass();
      task = yield* taskByKey(projectId, "a");
      expect(task.state).toBe("in_review");
      expect([first, second]).not.toContain(task.reviewerThreadId);
      expect(agents.thread(task.reviewerThreadId).running).toBe(true);
      expect((yield* verdict(agents, projectId, "a", "approve", "Good.")).state).toBe("merging");
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("starts review only once checks really pass at the head the worker submitted", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId } = yield* approvedProject(agents, [{ key: "a" }]);
      const worker = (yield* taskByKey(projectId, "a")).workerThreadId;
      assert.isNotNull(worker);
      const submit = Effect.fn("test.submit")(function* () {
        yield* factory.submitResult(
          { threadId: worker },
          { pullRequestUrl: PR, headSha: "h1", summary: "Did a." },
        );
        agents.endTurn(worker);
      });
      const host = (status: Partial<FactoryPullRequestStatus>) =>
        agents.setPullRequest(PR, { headBranch: branchOf(worker), headSha: "h1", ...status });
      const sentBack = Effect.fn("test.sentBack")(function* (why: string) {
        yield* pass(true);
        expect((yield* taskByKey(projectId, "a")).state).toBe("working");
        expect(agents.thread(worker).messages.at(-1)?.text).toContain(why);
      });

      // Pushed after submitting: the host's head is not the one submitted.
      yield* submit();
      host({ checks: "passing", headSha: "h2" });
      yield* sentBack("h2");
      // A conflict goes back even while the checks pass.
      yield* submit();
      host({ checks: "passing", conflicts: true });
      yield* sentBack("conflicts");
      // Checks the host has not run yet hold it.
      yield* submit();
      host({ checks: "pending" });
      yield* pass(true);
      expect((yield* taskByKey(projectId, "a")).state).toBe("awaiting_checks");
      // With no checks at all it waits a few minutes for some to appear, then goes to review.
      host({ checks: "none" });
      yield* pass(true);
      expect((yield* taskByKey(projectId, "a")).state).toBe("awaiting_checks");
      yield* TestClock.adjust("5 minutes");
      yield* pass(true);
      expect((yield* taskByKey(projectId, "a")).state).toBe("in_review");

      // Dropped from the merge queue while merging: back to the worker with the host's reason.
      yield* verdict(agents, projectId, "a", "approve", "Good.");
      expect((yield* taskByKey(projectId, "a")).state).toBe("merging");
      host({
        checks: "passing",
        mergeQueueRemoval: {
          reason: "A queued build failed.",
          at: DateTime.formatIso(yield* DateTime.now),
        },
      });
      yield* sentBack("A queued build failed.");
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("sends back a pull request from another repository or another branch", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId } = yield* approvedProject(agents, [{ key: "a" }]);
      const worker = (yield* taskByKey(projectId, "a")).workerThreadId;
      assert.isNotNull(worker);
      for (const [status, why] of [
        [
          { ownRepository: false, headBranch: branchOf(worker) },
          "not in this project's repository",
        ],
        [{ headBranch: "someone/else" }, "someone/else"],
      ] as const) {
        yield* factory.submitResult(
          { threadId: worker },
          { pullRequestUrl: PR, headSha: "h1", summary: "Did a." },
        );
        agents.endTurn(worker);
        agents.setPullRequest(PR, { checks: "passing", headSha: "h1", ...status });
        yield* pass(true);
        expect((yield* taskByKey(projectId, "a")).state).toBe("working");
        expect(agents.thread(worker).messages.at(-1)?.text).toContain(why);
      }
      expect(reviewerThreads(agents)).toEqual([]);
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect(
    "keeps rework under the worker cap, and does not count a paused project's workers",
    () => {
      const agents = makeFakeAgents();
      return Effect.gen(function* () {
        const factory = yield* Factory;
        const states = (projectId: FactoryProjectId) =>
          factory
            .listTasks(projectId)
            .pipe(Effect.map((tasks) => tasks.map((task) => [task.key, task.state])));
        const first = yield* approvedProject(agents, [{ key: "a" }, { key: "b" }]);
        expect(yield* states(first.projectId)).toEqual([
          ["a", "working"],
          ["b", "queued"],
        ]);
        // `a` goes to review, which frees the only worker for `b`.
        yield* submitGreen(agents, first.projectId, "a", PR, "h1");
        expect(yield* states(first.projectId)).toEqual([
          ["a", "in_review"],
          ["b", "working"],
        ]);
        // Rework on `a` waits while `b` holds the worker, then takes it when `b` submits.
        yield* verdict(agents, first.projectId, "a", "changes_requested", "Fix it.");
        expect(yield* states(first.projectId)).toEqual([
          ["a", "changes_requested"],
          ["b", "working"],
        ]);
        yield* submitGreen(
          agents,
          first.projectId,
          "b",
          "https://git.example.test/repo/pull/6",
          "b1",
        );
        expect(yield* states(first.projectId)).toEqual([
          ["a", "working"],
          ["b", "in_review"],
        ]);
        // A paused project holds its tasks but no worker.
        yield* factory.setProjectState({ projectId: first.projectId, action: "pause" });
        const second = yield* approvedProject(agents, [{ key: "c" }]);
        expect(yield* states(second.projectId)).toEqual([["c", "working"]]);
      }).pipe(Effect.provide(layerFor(agents, { settings: { maxWorkers: 1 } })));
    },
  );

  it.effect("starts the reminders over when the user retries a lead that would not split", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const engine = yield* FactoryEngine.FactoryEngine;
      const created = yield* factory.createProject({
        document: { kind: "url", location: "https://docs.example.test/design" },
        projectId: REPO,
      });
      yield* pass();
      const lead = (yield* factory.getProject(created.id)).leadThreadId;
      // Three quiet turns get three reminders; after the fourth the user is asked.
      for (let turn = 0; turn < 3; turn += 1) {
        agents.endTurn(lead);
        yield* pass();
        expect(yield* engine.wakeLead(created.id)).toHaveLength(1);
      }
      agents.endTurn(lead);
      yield* pass();
      const card = (yield* openAsks(created.id)).find((ask) => ask.taskId === null);
      assert.isDefined(card);
      expect(card.title).toContain("stopped without proposing tasks");
      // Retry wakes the lead again instead of asking again.
      yield* factory.answerAsk({ askId: card.id, optionKey: "retry" });
      yield* pass();
      expect(yield* engine.wakeLead(created.id)).toHaveLength(1);
      expect(yield* openAsks(created.id)).toEqual([]);
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect(
    "starts a worker that failed to start on the model set now, once the user retries",
    () => {
      const agents = makeFakeAgents();
      return Effect.gen(function* () {
        const factory = yield* Factory;
        agents.brokenModels.add(flash.model);
        const { projectId } = yield* approvedProject(agents, [{ key: "a" }]);
        let task = yield* taskByKey(projectId, "a");
        expect(task.state).toBe("needs_you");
        const card = (yield* openAsks(projectId)).find((ask) => ask.taskId === task.id);
        assert.isDefined(card);
        expect(card.title).toContain("Couldn't start");

        // The user points the workers at a model that runs, then taps Retry.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          factory: { workerModel: opus },
        });
        yield* factory.answerAsk({ askId: card.id, optionKey: "retry" });
        yield* pass();
        yield* pass();
        task = yield* taskByKey(projectId, "a");
        expect(task.state).toBe("working");
        expect(agents.thread(task.workerThreadId).model).toEqual(opus);
        // The attempt names the model that works, so the reviewer comes from another family.
        const attempts = (yield* factory.getTask({ taskId: task.id })).attempts;
        expect(attempts.map((attempt) => attempt.workerModel?.model)).toEqual([
          flash.model,
          opus.model,
        ]);
      }).pipe(Effect.provide(layerFor(agents)));
    },
  );

  it.effect(
    "starts a worker that failed to start with the options set now, when only an option changed",
    () => {
      const agents = makeFakeAgents();
      const refused = { ...flash, options: [{ id: "effort", value: "extreme" }] };
      const fixed = { ...flash, options: [{ id: "effort", value: "high" }] };
      return Effect.gen(function* () {
        const factory = yield* Factory;
        agents.brokenOptions.add("effort=extreme");
        const { projectId } = yield* approvedProject(agents, [{ key: "a" }]);
        let task = yield* taskByKey(projectId, "a");
        const card = (yield* openAsks(projectId)).find((ask) => ask.taskId === task.id);
        assert.isDefined(card);
        expect(card.title).toContain("Couldn't start");

        // The user fixes only the option, then taps Retry.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          factory: { workerModel: fixed },
        });
        yield* factory.answerAsk({ askId: card.id, optionKey: "retry" });
        yield* pass();
        yield* pass();
        task = yield* taskByKey(projectId, "a");
        expect(task.state).toBe("working");
        expect(agents.thread(task.workerThreadId).model).toEqual(fixed);
      }).pipe(Effect.provide(layerFor(agents, { settings: { workerModel: refused } })));
    },
  );

  it.effect("takes a typed answer to the stalled-lead card as a retry and passes it on", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const engine = yield* FactoryEngine.FactoryEngine;
      const created = yield* factory.createProject({
        document: { kind: "url", location: "https://docs.example.test/design" },
        projectId: REPO,
      });
      yield* pass();
      const lead = (yield* factory.getProject(created.id)).leadThreadId;
      for (let turn = 0; turn < 3; turn += 1) {
        agents.endTurn(lead);
        yield* pass();
        yield* engine.wakeLead(created.id);
      }
      agents.endTurn(lead);
      yield* pass();
      const card = (yield* openAsks(created.id)).find((ask) => ask.taskId === null);
      assert.isDefined(card);
      // CTO mode lets the user type on any decision card; that arrives with no option key.
      yield* factory.answerAsk({ askId: card.id, text: "Use the v2 document instead." });
      yield* pass();
      const delivered = yield* engine.wakeLead(created.id);
      expect(delivered.map((entry) => entry.text).join("\n")).toContain(
        "Use the v2 document instead.",
      );
      expect(yield* openAsks(created.id)).toEqual([]);
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("resumes a task once the user answers, even while its worker's question waits", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
      const task = yield* taskByKey(projectId, "a");
      yield* factory.askLead({ threadId: task.workerThreadId! }, { question: "Which region?" });
      yield* factory.escalate(
        { threadId: lead },
        { taskId: task.id, kind: "approval", title: "Use the paid API?", body: "It costs money." },
      );
      expect((yield* taskByKey(projectId, "a")).state).toBe("needs_you");
      const card = (yield* openAsks(projectId)).find((ask) => ask.addressedTo === "user");
      assert.isDefined(card);
      yield* factory.answerAsk({ askId: card.id, optionKey: "approve" });
      yield* pass();
      expect((yield* taskByKey(projectId, "a")).state).toBe("working");
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("relaunches an escalated worker from the earlier worker's branch", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const { projectId } = yield* approvedProject(agents, [{ key: "a" }]);
      const firstWorker = (yield* taskByKey(projectId, "a")).workerThreadId;
      for (const head of ["h1", "h2"]) {
        yield* submitGreen(agents, projectId, "a", PR, head);
        yield* verdict(agents, projectId, "a", "changes_requested", `Fix ${head}.`);
      }
      const escalated = (yield* taskByKey(projectId, "a")).workerThreadId;
      expect(escalated).not.toBe(firstWorker);
      // The server stopped after recording the new worker but before its thread started.
      agents.threads.delete(escalated!);
      yield* pass();
      expect(agents.thread(escalated).workspace).toEqual({
        kind: "worktree",
        baseRef: branchOf(firstWorker),
      });
      expect(agents.thread(escalated).prompt).toContain("Fix h2.");
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("gives a reopened task's new worker the lead's note", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
      const task = yield* taskByKey(projectId, "a");
      yield* factory.leadSetTaskState(
        { threadId: lead },
        { taskId: task.id, state: "failed", note: "The old API is gone." },
      );
      yield* pass();
      yield* factory.leadSetTaskState(
        { threadId: lead },
        { taskId: task.id, state: "queued", note: "Use the v2 API this time." },
      );
      yield* pass();
      const reopened = yield* taskByKey(projectId, "a");
      expect(reopened.workerThreadId).not.toBe(task.workerThreadId);
      expect(agents.thread(reopened.workerThreadId).prompt).toContain("Use the v2 API this time.");
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("starts a new lead on a fresh thread when the lead's thread is deleted", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
      agents.thread(lead).deleted = true;
      yield* pass();
      const next = (yield* factory.getProject(projectId)).leadThreadId;
      expect(next).not.toBe(lead);
      expect(agents.thread(next).prompt).toContain("already approved");
    }).pipe(Effect.provide(layerFor(agents)));
  });
});

describe("FactoryEngine cleanup", () => {
  it.effect(
    "retires each reviewer after its verdict and a finished task's threads, keeping the worker's branch",
    () => {
      const agents = makeFakeAgents();
      return Effect.gen(function* () {
        const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
        const worker = (yield* taskByKey(projectId, "a")).workerThreadId;
        const firstReview = (yield* submitGreen(agents, projectId, "a", PR, "h1")).reviewerThreadId;
        yield* verdict(agents, projectId, "a", "changes_requested", "Fix it.");
        expect(agents.thread(firstReview).retired).toBe(true);
        expect(agents.thread(worker).retired).toBe(false);
        yield* submitGreen(agents, projectId, "a", PR, "h2");
        yield* verdict(agents, projectId, "a", "approve", "Good.");
        const done = yield* mergeAndProve(agents, projectId, "a", PR);
        expect(done.state).toBe("done");
        // Every reviewer and proof checker is gone with its branch; the lead stays.
        const checkers = reviewerThreads(agents);
        expect(checkers.map((thread) => [thread.retired, thread.branchDeleted])).toEqual(
          checkers.map(() => [true, true]),
        );
        expect(agents.thread(lead).retired).toBe(false);
        expect([agents.thread(worker).retired, agents.thread(worker).branchDeleted]).toEqual([
          true,
          false,
        ]);
      }).pipe(Effect.provide(layerFor(agents)));
    },
  );

  it.effect(
    "stops every running turn, the lead's too, on pause and resumes without a stall",
    () => {
      const agents = makeFakeAgents();
      return Effect.gen(function* () {
        const factory = yield* Factory;
        const engine = yield* FactoryEngine.FactoryEngine;
        const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
        const worker = (yield* taskByKey(projectId, "a")).workerThreadId;
        agents.thread(lead).running = true;
        yield* factory.setProjectState({ projectId, action: "pause" });
        yield* pass();
        expect(agents.interrupted.toSorted()).toEqual([lead, worker].toSorted());

        yield* factory.setProjectState({ projectId, action: "resume" });
        yield* pass();
        // The stopped worker is told to go on; it does not count as a quiet turn.
        expect(agents.thread(worker).messages.at(-1)?.text).toContain("running again");
        expect((yield* engine.wakeLead(projectId)).map((entry) => entry.key.split(":")[0])).toEqual(
          ["resume"],
        );
        for (let turn = 0; turn < 2; turn += 1) {
          agents.endTurn(worker);
          yield* pass();
          expect(agents.thread(worker).messages.at(-1)?.text).toContain("still open");
        }
      }).pipe(Effect.provide(layerFor(agents)));
    },
  );

  it.effect("forgets an ended project's records once clients stop showing it", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const factory = yield* Factory;
      const { projectId } = yield* approvedProject(agents, [{ key: "a" }]);
      const rows = sql<{
        readonly n: number;
      }>`SELECT COUNT(*) AS n FROM factory_engine_sent WHERE project_id = ${projectId}`.pipe(
        Effect.map((result) => result[0]?.n ?? 0),
      );
      yield* factory.setProjectState({ projectId, action: "cancel" });
      yield* pass();
      expect(yield* rows).toBeGreaterThan(0);
      yield* TestClock.adjust("8 days");
      yield* pass();
      expect(yield* rows).toBe(0);
    }).pipe(Effect.provide(layerFor(agents)));
  });
});

describe("FactoryEngine pull request reads", () => {
  it.effect("reads a pull request waiting on the user's merge only every ten minutes", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const { projectId } = yield* approvedProject(agents, [{ key: "a" }], "start_full_stop");
      yield* submitGreen(agents, projectId, "a", PR, "h1");
      expect((yield* verdict(agents, projectId, "a", "approve", "Good.")).state).toBe(
        "awaiting_merge",
      );
      const reads = () => agents.pullRequestReads.filter((url) => url === PR).length;
      yield* pass(true);
      const first = reads();
      yield* pass(true);
      expect(reads()).toBe(first);
      // Merged by the user on the host: seen at the next slow read, then proved.
      const task = yield* taskByKey(projectId, "a");
      agents.setPullRequest(PR, {
        state: "merged",
        checks: "passing",
        headBranch: branchOf(task.workerThreadId),
        headSha: "h1",
        mergeCommitSha: "abcdef1234",
      });
      yield* TestClock.adjust("10 minutes");
      yield* pass(true);
      expect(reads()).toBe(first + 1);
      const proving = yield* taskByKey(projectId, "a");
      expect([proving.state, proving.mergeSha]).toEqual(["proving", "abcdef1234"]);
    }).pipe(Effect.provide(layerFor(agents)));
  });
});

describe("FactoryEngine lead", () => {
  it.effect("moves the lead to the fallback planner when its provider's usage runs out", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
      agents.thread(lead).usageLimited = true;
      agents.endTurn(lead);
      yield* pass();
      const items = yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId);
      expect(items.map((entry) => entry.key.split(":")[0])).toEqual(["fallback"]);
      expect(agents.thread(lead).messages.at(-1)?.model).toEqual(opus);
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect(
    "asks for a planner model on a card CTO mode shows, then starts the lead on Retry",
    () => {
      const agents = makeFakeAgents();
      return Effect.gen(function* () {
        const factory = yield* Factory;
        const created = yield* factory.createProject({
          document: { kind: "url", location: "https://docs.example.test/design" },
          projectId: REPO,
        });
        yield* pass();
        expect(agents.startCalls).toEqual([]);
        const snapshot = yield* factory.snapshot;
        const project = snapshot.projects.find((each) => each.id === created.id);
        const ask = snapshot.asks.find((each) => each.status === "open");
        assert.isDefined(project);
        assert.isDefined(ask);
        expect(ask.title).toContain("No planner model");
        const card = factoryCardOf({ ask, project, tasks: new Map(), skipped: new Map() });
        expect(card?.options.map((option) => option.key)).toEqual(["retry", "cancel"]);
        // The lead's thread does not exist yet, so neither the card nor the board links to it.
        expect(card?.leadStarted).toBe(false);
        expect(project.leadStartedAt).toBeNull();

        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          factory: { plannerModel: astra },
        });
        yield* factory.answerAsk({ askId: ask.id, optionKey: "retry" });
        yield* pass();
        expect(agents.startCalls).toEqual([project.leadThreadId]);
        expect(agents.thread(project.leadThreadId).model).toEqual(astra);
        const started = yield* factory.getProject(created.id);
        expect(started.leadStartedAt).not.toBeNull();
        expect(
          factoryCardOf({
            ask: { ...ask, status: "open" },
            project: started,
            tasks: new Map(),
            skipped: new Map(),
          })?.leadStarted,
        ).toBe(true);
      }).pipe(Effect.provide(layerFor(agents, { settings: { plannerModel: null } })));
    },
  );

  it.effect("links the lead only after a lead that failed to start does start", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      agents.brokenModels.add(astra.model);
      const created = yield* factory.createProject({
        document: { kind: "url", location: "https://docs.example.test/design" },
        projectId: REPO,
      });
      yield* pass();
      const ask = (yield* openAsks(created.id)).find((each) => each.taskId === null);
      assert.isDefined(ask);
      expect(ask.title).toContain("Couldn't start");
      const project = yield* factory.getProject(created.id);
      expect(project.leadThreadId).not.toBeNull();
      expect(project.leadStartedAt).toBeNull();

      agents.brokenModels.delete(astra.model);
      yield* factory.answerAsk({ askId: ask.id, optionKey: "retry" });
      yield* pass();
      const started = yield* factory.getProject(created.id);
      expect(agents.startCalls).toEqual([started.leadThreadId]);
      expect(started.leadStartedAt).not.toBeNull();
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("offers the lead a fresh proof after the user asks to investigate a failed one", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
      yield* submitGreen(agents, projectId, "a", PR, "h1");
      yield* verdict(agents, projectId, "a", "approve", "Good.");
      const merging = yield* taskByKey(projectId, "a");
      agents.setPullRequest(PR, {
        state: "merged",
        checks: "passing",
        headBranch: branchOf(merging.workerThreadId),
        headSha: "h1",
        mergeCommitSha: mergeShaOf("a"),
      });
      yield* pass(true);
      yield* verdict(agents, projectId, "a", "changes_requested", "The page returns 500.");
      const card = (yield* factory.snapshot).asks.find(
        (ask) => ask.kind === "failed_proof" && ask.status === "open",
      );
      assert.isDefined(card);
      yield* factory.answerAsk({ askId: card.id, optionKey: "investigate" });
      yield* pass();
      const task = yield* taskByKey(projectId, "a");
      expect([task.state, task.inconclusiveStage]).toEqual(["review_inconclusive", "proof"]);

      agents.endTurn(lead);
      const delivered = yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId);
      const inconclusive = delivered.find((entry) => entry.key.startsWith("inconclusive:"));
      expect(inconclusive?.text).toContain(
        "after-merge proof (`factory_set_task_state` `proving`)",
      );

      // Taking that offer starts a new proof checker at the same merge commit.
      yield* factory.leadSetTaskState(
        { threadId: lead },
        { taskId: task.id, state: "proving", note: "Fixed the config; check again." },
      );
      yield* pass();
      const proving = yield* taskByKey(projectId, "a");
      expect(proving.state).toBe("proving");
      expect(agents.thread(proving.reviewerThreadId).workspace).toEqual({
        kind: "commit",
        sha: mergeShaOf("a"),
      });
    }).pipe(Effect.provide(layerFor(agents)));
  });

  it.effect("sends a lead wake-up cut short by a restart again, as it was", () => {
    const agents = makeFakeAgents();
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { projectId, lead } = yield* approvedProject(agents, [{ key: "a" }]);
      agents.endTurn(lead);
      const items = JSON.stringify([{ key: "question:q1", text: "Which region?" }]);
      yield* sql`INSERT INTO factory_engine_wake (project_id, send_key, text, items) VALUES (${projectId}, ${"wake:cut-short"}, ${"Factory update: Which region?"}, ${items})`;
      const delivered = yield* (yield* FactoryEngine.FactoryEngine).wakeLead(projectId);
      expect(delivered).toEqual([{ key: "question:q1", text: "Which region?" }]);
      expect(agents.sentKeys.at(-1)).toBe("wake:cut-short");
      expect(agents.thread(lead).messages.at(-1)?.text).toBe("Factory update: Which region?");
      const left = yield* sql`SELECT project_id FROM factory_engine_wake`;
      expect(left).toEqual([]);
    }).pipe(Effect.provide(layerFor(agents)));
  });
});
