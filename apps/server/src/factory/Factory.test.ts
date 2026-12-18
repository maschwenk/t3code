import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  canTransitionFactoryProject,
  canTransitionFactoryTask,
  FACTORY_PROJECT_TRANSITIONS,
  FACTORY_TASK_TRANSITIONS,
  type FactoryError,
  type FactoryProject,
  FactoryProjectId,
  type FactoryProjectState,
  type FactoryTask,
  FactoryTaskId,
  type FactoryTaskState,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import { Factory } from "./Factory.ts";
import * as FactoryLive from "./FactoryLive.ts";
import * as FactoryStore from "./FactoryStore.ts";

const model = (instance: string, id: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model: id,
});
const flash = model("gateway", "deepseek-v4.1-flash");
const opus = model("claudeAgent", "claude-opus-5-5");

const LEAD = ThreadId.make("thread:lead");
const WORKER = ThreadId.make("thread:worker");
const WORKER_2 = ThreadId.make("thread:worker-2");
const REVIEWER = ThreadId.make("thread:reviewer");
const STRANGER = ThreadId.make("thread:stranger");

const layerFor = (filename: string, enabled = true) =>
  FactoryLive.layer.pipe(
    Layer.provideMerge(FactoryStore.layer),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        factory: { enabled, workerModel: flash, complexWorkerModel: opus, maxRejections: 3 },
      }),
    ),
    Layer.provide(NodeCrypto.layerSecureRandom),
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
  );

const layer = layerFor(":memory:");

const failureReason = <A>(exit: Exit.Exit<A, FactoryError>) => {
  if (Exit.isSuccess(exit)) return "succeeded";
  const reason = exit.cause.reasons[0];
  return reason?._tag === "Fail" ? reason.error.reason : "died";
};

/** A running project led by `LEAD`, its tasks queued. */
const runningProject = Effect.fn("test.runningProject")(function* (
  tasks: ReadonlyArray<{
    readonly key: string;
    readonly kind?: FactoryTask["kind"];
    readonly dependsOn?: ReadonlyArray<string>;
  }>,
  mode: "start" | "start_full_stop" = "start",
) {
  const factory = yield* Factory;
  const project = yield* factory.createProject({
    document: { kind: "file", location: "/docs/design.md" },
    projectId: ProjectId.make("project:repo"),
  });
  yield* factory.setLeadThread(project.id, LEAD);
  const proposed = yield* factory.proposeTasks(
    { threadId: LEAD },
    {
      tasks: tasks.map((task) => ({
        key: task.key,
        title: `Do ${task.key}`,
        kind: task.kind ?? "feature",
        complexity: "normal" as const,
        brief: `Brief for ${task.key}`,
        ...(task.dependsOn === undefined ? {} : { dependsOn: task.dependsOn }),
      })),
    },
  );
  yield* factory.answerAsk({ askId: proposed.askId, optionKey: mode });
  return { projectId: project.id, taskIds: proposed.tasks.map((task) => task.id) };
});

/** A queued task through its worker's pull request and green checks, into review. */
const intoReview = Effect.fn("test.intoReview")(function* (taskId: FactoryTaskId) {
  const factory = yield* Factory;
  yield* factory.startAttempt(taskId, { threadId: WORKER, model: flash });
  const submitted = yield* factory.submitResult(
    { threadId: WORKER },
    { pullRequestUrl: "https://example.test/pr/1", headSha: "abc123", summary: "Did it." },
  );
  assert.strictEqual(submitted.state, "awaiting_checks");
  yield* factory.transitionTask(taskId, "in_review");
  return yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
});

const TIME = "2026-12-18T20:00:00.000Z";

const seedProject = (id: string, state: FactoryProjectState): FactoryProject => ({
  id: FactoryProjectId.make(`factory-project:${id}`),
  title: "Seeded",
  document: { kind: "file", location: "/docs/seed.md" },
  projectId: ProjectId.make("project:repo"),
  state,
  mergeMode: "full_send",
  leadThreadId: LEAD,
  splitApprovedAt: TIME,
  createdAt: TIME,
  updatedAt: TIME,
});

const seedTask = (
  projectId: FactoryProjectId,
  id: string,
  state: FactoryTaskState,
  resumeState: FactoryTaskState | null = null,
): FactoryTask => ({
  id: FactoryTaskId.make(`factory-task:${id}`),
  projectId,
  key: id,
  ordinal: 0,
  title: "Seeded task",
  kind: "feature",
  complexity: "normal",
  brief: "",
  dependsOn: [],
  state,
  resumeState,
  modelRoute: flash,
  workerThreadId: WORKER,
  reviewerThreadId: null,
  reviewerModel: null,
  result: {
    kind: "pull_request",
    pullRequestUrl: "https://example.test/pr/1",
    headSha: "abc",
    summary: "",
  },
  attempts: 1,
  rejections: 0,
  lastProgress: null,
  stateReason: null,
  stateChangedAt: TIME,
  createdAt: TIME,
  updatedAt: TIME,
});

const TASK_STATES = Object.keys(FACTORY_TASK_TRANSITIONS) as Array<FactoryTaskState>;
const PROJECT_STATES = Object.keys(FACTORY_PROJECT_TRANSITIONS) as Array<FactoryProjectState>;

describe("Factory transitions", () => {
  it.effect("moves a task exactly where the table allows and refuses every other move", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const store = yield* FactoryStore.FactoryStore;
      const project = seedProject("table", "running");
      yield* store.putProject(project);
      const mismatches: Array<string> = [];
      for (const from of TASK_STATES.filter((state) => state !== "needs_you")) {
        for (const to of TASK_STATES) {
          const task = seedTask(project.id, `${from}-${to}`, from);
          yield* store.putTask(task);
          const exit = yield* Effect.exit(factory.transitionTask(task.id, to));
          // The seeded result is a pull request on a full-send project: done without a merge
          // needs a report, and awaiting_merge is for full-stop projects.
          const guarded =
            (to === "done" && (from === "in_review" || from === "approved")) ||
            (from === "approved" && to === "awaiting_merge");
          const expected = canTransitionFactoryTask(from, to, null) && !guarded;
          if (Exit.isSuccess(exit) !== expected) {
            mismatches.push(`${from} → ${to}: ${failureReason(exit)}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("returns a task waiting on the user to where it was, or wherever that state goes", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const store = yield* FactoryStore.FactoryStore;
      const project = seedProject("needs-you", "running");
      yield* store.putProject(project);
      const mismatches: Array<string> = [];
      for (const resume of ["working", "proving", "awaiting_merge"] as const) {
        for (const to of TASK_STATES) {
          const task = seedTask(project.id, `${resume}-${to}`, "needs_you", resume);
          yield* store.putTask(task);
          const exit = yield* Effect.exit(factory.transitionTask(task.id, to));
          const expected =
            to !== "needs_you" && (to === resume || FACTORY_TASK_TRANSITIONS[resume].includes(to));
          if (Exit.isSuccess(exit) !== expected) {
            mismatches.push(`needs_you(${resume}) → ${to}: ${failureReason(exit)}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("moves a project exactly where the table allows", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const store = yield* FactoryStore.FactoryStore;
      const mismatches: Array<string> = [];
      for (const from of PROJECT_STATES) {
        for (const to of PROJECT_STATES) {
          const project = seedProject(`${from}-${to}`, from);
          yield* store.putProject(project);
          const exit = yield* Effect.exit(factory.transitionProject(project.id, to));
          if (Exit.isSuccess(exit) !== canTransitionFactoryProject(from, to)) {
            mismatches.push(`${from} → ${to}: ${failureReason(exit)}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pauses, resumes, cancels and reopens a project without losing its tasks", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* intoReview(taskId);

      const states: Array<FactoryProjectState> = [];
      for (const action of ["pause", "resume", "cancel", "reopen"] as const) {
        states.push((yield* factory.setProjectState({ projectId, action })).state);
      }
      // The split was approved, so reopening goes back to running with the task where it was.
      expect(states).toEqual(["paused", "running", "cancelled", "running"]);
      assert.strictEqual((yield* factory.getTask({ taskId })).task.state, "in_review");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("reopens a cancelled task to the queue and a cancelled split to splitting", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* factory.setTaskState({ taskId, action: "cancel" });
      assert.strictEqual(
        (yield* factory.setTaskState({ taskId, action: "reopen" })).state,
        "queued",
      );

      const project = yield* factory.createProject({
        document: { kind: "url", location: "https://example.test/docs/plan.md" },
        projectId: ProjectId.make("project:repo"),
      });
      assert.strictEqual(project.title, "plan");
      yield* factory.setProjectState({ projectId: project.id, action: "cancel" });
      assert.strictEqual(
        (yield* factory.setProjectState({ projectId: project.id, action: "reopen" })).state,
        "splitting",
      );
    }).pipe(Effect.provide(layer)),
  );
});

describe("Factory work", () => {
  it.effect("takes a task from the split through review, merge and proof to done", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, taskIds } = yield* runningProject([
        { key: "schema" },
        { key: "api", dependsOn: ["schema"] },
      ]);
      expect(
        (yield* factory.listTasks(projectId)).map((task) => [task.key, task.state, task.dependsOn]),
      ).toEqual([
        ["schema", "queued", []],
        ["api", "queued", ["schema"]],
      ]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);

      yield* intoReview(taskId);
      const rejected = yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "changes_requested", reasons: "Missing a test." },
      );
      expect([rejected.task.state, rejected.task.rejections, rejected.task.stateReason]).toEqual([
        "changes_requested",
        1,
        "Missing a test.",
      ]);
      // The reviewer's role ends with its verdict.
      assert.deepStrictEqual(yield* factory.rolesOf(REVIEWER), []);

      // The same worker thread reworks it, so no new attempt starts.
      yield* factory.transitionTask(taskId, "working");
      yield* factory.submitResult(
        { threadId: WORKER },
        { pullRequestUrl: "https://example.test/pr/1", headSha: "def456", summary: "Added it." },
      );
      // Red checks hand it back to the worker with the check's name.
      const red = yield* factory.transitionTask(taskId, "working", { reason: "lint failed" });
      assert.strictEqual(red.stateReason, "lint failed");
      yield* factory.submitResult(
        { threadId: WORKER },
        { pullRequestUrl: "https://example.test/pr/1", headSha: "fed789", summary: "Fixed lint." },
      );
      yield* factory.transitionTask(taskId, "in_review");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      const approved = yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "approve", reasons: "Looks right." },
      );
      assert.strictEqual(approved.task.state, "approved");

      yield* factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "merging" });
      yield* factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "proving" });
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      const proved = yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "approve", reasons: "Live and working." },
      );
      assert.strictEqual(proved.task.state, "done");

      const detail = yield* factory.getTask({ taskId });
      assert.strictEqual(detail.attempts.length, 1);
      assert.isNotNull(detail.attempts[0]?.endedAt ?? null);
      expect(detail.attempts[0]?.result).toMatchObject({ headSha: "fed789" });
      expect(detail.verdicts.map((verdict) => [verdict.stage, verdict.verdict])).toEqual([
        ["review", "changes_requested"],
        ["review", "approve"],
        ["proof", "approve"],
      ]);
      expect(detail.verdicts[0]?.reviewerModel).toEqual(opus);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks the user before merging on a full-stop project, and holds until told", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }], "start_full_stop");
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* intoReview(taskId);
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      const refused = yield* Effect.exit(factory.transitionTask(taskId, "merging"));
      assert.strictEqual(failureReason(refused), "invalid_transition");

      yield* factory.transitionTask(taskId, "awaiting_merge");
      const mergeAsk = (yield* factory.getTask({ taskId })).asks.find(
        (ask) => ask.kind === "merge" && ask.status === "open",
      );
      assert.isDefined(mergeAsk);
      expect(mergeAsk.body).toContain("https://example.test/pr/1");

      yield* factory.answerAsk({ askId: mergeAsk.id, optionKey: "hold" });
      assert.strictEqual((yield* factory.getTask({ taskId })).task.state, "awaiting_merge");
      // Holding is not a dead end: the card comes back, and merge moves the task on.
      assert.strictEqual((yield* factory.reopenAsk({ askId: mergeAsk.id })).status, "open");
      yield* factory.answerAsk({ askId: mergeAsk.id, optionKey: "merge" });
      assert.strictEqual((yield* factory.getTask({ taskId })).task.state, "merging");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("redoes the split when the user asks, cancelling the proposed tasks", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const project = yield* factory.createProject({
        document: { kind: "file", location: "/docs/design.md" },
        projectId: ProjectId.make("project:repo"),
      });
      yield* factory.setLeadThread(project.id, LEAD);
      const first = yield* factory.proposeTasks(
        { threadId: LEAD },
        { tasks: [{ key: "a", title: "A", kind: "feature", complexity: "complex", brief: "A" }] },
      );
      // The approval card shows complex work routed to the complex model.
      assert.strictEqual(first.tasks[0]?.modelRoute, opus.model);
      yield* factory.answerAsk({ askId: first.askId, optionKey: "redo", text: "Split smaller." });
      assert.strictEqual((yield* factory.getProject(project.id)).state, "splitting");
      expect((yield* factory.listTasks(project.id)).map((task) => task.state)).toEqual([
        "cancelled",
      ]);
      const second = yield* factory.proposeTasks(
        { threadId: LEAD },
        { tasks: [{ key: "a1", title: "A1", kind: "feature", complexity: "normal", brief: "A1" }] },
      );
      assert.notStrictEqual(second.askId, first.askId);
      assert.strictEqual(second.tasks[0]?.modelRoute, flash.model);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("fails a task at the rejection limit and reopens it on the stronger model", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* intoReview(taskId);
      const states: Array<FactoryTaskState> = [];
      const routes: Array<string | undefined> = [];
      for (const round of [1, 2, 3]) {
        if (round > 1) {
          yield* factory.transitionTask(taskId, "working");
          yield* factory.submitResult(
            { threadId: WORKER },
            { pullRequestUrl: "https://example.test/pr/1", headSha: `r${round}`, summary: "." },
          );
          yield* factory.transitionTask(taskId, "in_review");
          yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
        }
        const { task } = yield* factory.recordVerdict(
          { threadId: REVIEWER },
          { verdict: "changes_requested", reasons: `round ${round}` },
        );
        states.push(task.state);
        routes.push(task.modelRoute?.model);
      }
      // Two rejections on the default worker route the next attempt to the complex model.
      expect(states).toEqual(["changes_requested", "changes_requested", "failed"]);
      expect(routes.slice(0, 2)).toEqual([flash.model, opus.model]);
      const reopened = yield* factory.transitionTask(taskId, "queued");
      expect([reopened.state, reopened.modelRoute?.model]).toEqual(["queued", opus.model]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("finishes an investigation with an approved report, without a merge", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "probe", kind: "other" }, { key: "fix" }]);
      const [probe, fix] = taskIds;
      assert.isDefined(probe);
      assert.isDefined(fix);
      yield* factory.startAttempt(probe, { threadId: WORKER, model: flash });
      const submitted = yield* factory.submitResult(
        { threadId: WORKER },
        { summary: "The cache misses on cold start.", reportPath: "/tmp/report.md" },
      );
      assert.strictEqual(submitted.state, "in_review");
      yield* factory.startReview(probe, { threadId: REVIEWER, model: opus });
      const done = yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "approve", reasons: "Evidence checks out." },
      );
      assert.strictEqual(done.task.state, "done");

      // A task that must land code cannot submit a report.
      yield* factory.startAttempt(fix, { threadId: WORKER_2, model: flash });
      const refused = yield* Effect.exit(
        factory.submitResult({ threadId: WORKER_2 }, { summary: "x", reportPath: "/tmp/r.md" }),
      );
      assert.strictEqual(failureReason(refused), "invalid_request");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("sends a failed proof to the user and an inconclusive review to the lead", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);

      yield* intoReview(taskId);
      const unsure = yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "inconclusive", reasons: "Could not run the app." },
      );
      assert.strictEqual(unsure.task.state, "review_inconclusive");
      yield* factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "in_review" });
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      yield* factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "merging" });
      yield* factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "proving" });
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      const failed = yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "changes_requested", reasons: "The page still 500s." },
      );
      expect([failed.task.state, failed.task.resumeState]).toEqual(["needs_you", "proving"]);
      const proofAsks = (yield* factory.getTask({ taskId })).asks.filter(
        (ask) => ask.kind === "failed_proof",
      );
      expect(proofAsks.map((ask) => [ask.status, ask.addressedTo, ask.body])).toEqual([
        ["open", "user", "The page still 500s."],
      ]);

      // Ending the task withdraws what it asked.
      yield* factory.setTaskState({ taskId, action: "cancel" });
      expect(
        (yield* factory.getTask({ taskId })).asks.map((ask) => [ask.kind, ask.status]),
      ).toEqual([["failed_proof", "withdrawn"]]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("routes a worker's question to the lead, and to the user when the lead escalates", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }, { key: "b" }]);
      const [a, b] = taskIds;
      assert.isDefined(a);
      assert.isDefined(b);
      yield* factory.startAttempt(a, { threadId: WORKER, model: flash });
      yield* factory.startAttempt(b, { threadId: WORKER_2, model: flash });

      const easy = yield* factory.askLead({ threadId: WORKER }, { question: "Which table?" });
      assert.strictEqual(easy.addressedTo, "lead");
      const answered = yield* factory.leadAnswer(
        { threadId: LEAD },
        { askId: easy.id, answer: "factory_tasks" },
      );
      expect(answered.answer).toMatchObject({ by: "lead", text: "factory_tasks" });
      // The user cannot answer a question meant for the lead.
      const hard = yield* factory.askLead({ threadId: WORKER_2 }, { question: "Drop the column?" });
      const refused = yield* Effect.exit(factory.answerAsk({ askId: hard.id, text: "yes" }));
      assert.strictEqual(failureReason(refused), "invalid_request");

      const escalated = yield* factory.escalate(
        { threadId: LEAD },
        {
          askId: hard.id,
          kind: "decision",
          title: "Drop the legacy column?",
          body: "It still has rows from 2024.",
          options: [
            { key: "drop", label: "Drop it" },
            { key: "keep", label: "Keep it" },
          ],
          recommended: "keep",
        },
      );
      expect([escalated.id, escalated.addressedTo, escalated.kind]).toEqual([
        hard.id,
        "user",
        "decision",
      ]);
      const waiting = (yield* factory.getTask({ taskId: b })).task;
      expect([waiting.state, waiting.resumeState]).toEqual(["needs_you", "working"]);
      yield* factory.answerAsk({ askId: hard.id, optionKey: "keep" });
      // The scheduler returns the task to where it was once the user answers.
      assert.strictEqual((yield* factory.transitionTask(b, "working")).state, "working");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses role calls from threads without the role", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* factory.startAttempt(taskId, { threadId: WORKER, model: flash });

      const calls: Record<string, Effect.Effect<unknown, FactoryError>> = {
        "a stranger submits": factory.submitResult(
          { threadId: STRANGER },
          { pullRequestUrl: "https://example.test/pr/9", headSha: "x", summary: "x" },
        ),
        "the worker moves its task as if it led": factory.leadSetTaskState(
          { threadId: WORKER },
          { taskId, state: "failed" },
        ),
        "a stranger proposes tasks": factory.proposeTasks(
          { threadId: STRANGER },
          { tasks: [{ key: "x", title: "x", kind: "other", complexity: "normal", brief: "x" }] },
        ),
        "the worker judges its own work": factory.recordVerdict(
          { threadId: WORKER },
          { verdict: "approve", reasons: "self-approved" },
        ),
        "a stranger reads status": factory.status({ threadId: STRANGER }, {}),
      };
      const reasons: Record<string, string> = {};
      for (const [name, call] of Object.entries(calls)) {
        reasons[name] = failureReason(yield* Effect.exit(call));
      }
      expect(Object.values(reasons)).toEqual(Array(5).fill("not_your_role"));

      const status = yield* factory.status({ threadId: WORKER }, {});
      expect([status.role, status.task?.task.id]).toEqual(["worker", taskId]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses client calls while the factory is off", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const exit = yield* Effect.exit(
        factory.createProject({
          document: { kind: "file", location: "/docs/design.md" },
          projectId: ProjectId.make("project:repo"),
        }),
      );
      assert.strictEqual(failureReason(exit), "disabled");
    }).pipe(Effect.provide(layerFor(":memory:", false))),
  );
});

describe("Factory storage", () => {
  it.effect(
    "keeps projects, tasks and roles across a restart on a database the server migrated",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-restart-" });
        const filename = `${dir}/statev2.sqlite`;
        // The server's own schema is there first, as on every machine that already runs T3.
        yield* runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

        const before = yield* Effect.gen(function* () {
          const { projectId, taskIds } = yield* runningProject([{ key: "a" }]);
          const [taskId] = taskIds;
          assert.isDefined(taskId);
          yield* intoReview(taskId);
          return { projectId, taskId };
        }).pipe(Effect.provide(layerFor(filename)));

        yield* Effect.gen(function* () {
          const factory = yield* Factory;
          assert.strictEqual((yield* factory.getProject(before.projectId)).state, "running");
          const detail = yield* factory.getTask({ taskId: before.taskId });
          expect([detail.task.state, detail.attempts.length]).toEqual(["in_review", 1]);
          // Roles are rebuilt from the saved rows, so agents keep their tools after a restart.
          expect(yield* factory.rolesOf(REVIEWER)).toEqual([
            { role: "reviewer", projectId: before.projectId, taskId: before.taskId },
          ]);
          expect((yield* factory.rolesOf(LEAD)).map((binding) => binding.role)).toEqual(["lead"]);
          const verdict = yield* factory.recordVerdict(
            { threadId: REVIEWER },
            { verdict: "approve", reasons: "ok" },
          );
          assert.strictEqual(verdict.task.state, "approved");
        }).pipe(Effect.provide(layerFor(filename)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
