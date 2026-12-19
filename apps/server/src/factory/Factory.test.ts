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
  FactoryProposeTasksInput,
  type FactoryTask,
  FactoryTaskId,
  type FactoryTaskState,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import { Factory } from "./Factory.ts";
import { dependenciesDone } from "./factoryRules.ts";
import * as FactoryLive from "./FactoryLive.ts";
import * as FactoryStore from "./FactoryStore.ts";

const model = (instance: string, id: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instance),
  model: id,
});
const flash = model("gateway", "deepseek-v4.1-flash");
const opus = model("claudeAgent", "claude-opus-5-5");
const neon = model("antigravity", "gemini-4-neon");
const astra = model("codex", "gpt-6.3-astra");

const LEAD = ThreadId.make("thread:lead");
const LEAD_2 = ThreadId.make("thread:lead-2");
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

const decodeProposeTasks = Schema.decodeExit(FactoryProposeTasksInput);

const failureReason = <A>(exit: Exit.Exit<A, FactoryError>) => {
  if (Exit.isSuccess(exit)) return "succeeded";
  const reason = exit.cause.reasons[0];
  return reason?._tag === "Fail" ? reason.error.reason : "died";
};

const proposal = (key: string, dependsOn?: ReadonlyArray<string>) => ({
  key,
  title: `Do ${key}`,
  kind: "feature" as const,
  complexity: "normal" as const,
  brief: `Brief for ${key}`,
  ...(dependsOn === undefined ? {} : { dependsOn }),
});

/** A project led by `lead` with its split proposed and waiting on the user. */
const proposedProject = Effect.fn("test.proposedProject")(function* (
  tasks: ReadonlyArray<{
    readonly key: string;
    readonly kind?: FactoryTask["kind"];
    readonly dependsOn?: ReadonlyArray<string>;
  }>,
  lead: ThreadId = LEAD,
) {
  const factory = yield* Factory;
  const project = yield* factory.createProject({
    document: { kind: "file", location: "/docs/design.md" },
    projectId: ProjectId.make("project:repo"),
  });
  yield* factory.setLeadThread(project.id, lead);
  const proposed = yield* factory.proposeTasks(
    { threadId: lead },
    {
      tasks: tasks.map((task) => ({
        ...proposal(task.key, task.dependsOn),
        kind: task.kind ?? "feature",
      })),
    },
  );
  assert.isNotNull(proposed.askId);
  return { projectId: project.id, askId: proposed.askId, taskIds: proposed.tasks.map((t) => t.id) };
});

/** A running project led by `LEAD` (or `lead`), its tasks queued. */
const runningProject = Effect.fn("test.runningProject")(function* (
  tasks: Parameters<typeof proposedProject>[0],
  mode: "start" | "start_full_stop" = "start",
  lead: ThreadId = LEAD,
) {
  const factory = yield* Factory;
  const { projectId, askId, taskIds } = yield* proposedProject(tasks, lead);
  yield* factory.answerAsk({ askId, optionKey: mode });
  return { projectId, taskIds };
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
          // Seeded with a pull request on a full-send project: done without a merge needs a report,
          // awaiting_merge is for full stop, working reaches review only by submitting a report, an
          // inconclusive check retries at its verdict's stage (none here), and only the user's
          // answer or recordMerge moves a merge on.
          const guarded =
            (to === "done" && (from === "in_review" || from === "approved")) ||
            (from === "approved" && to === "awaiting_merge") ||
            (from === "working" && to === "in_review") ||
            (from === "review_inconclusive" && (to === "in_review" || to === "proving")) ||
            (from === "awaiting_merge" && to === "merging") ||
            (from === "merging" && to === "proving");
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
          const guarded =
            (resume === "working" && to === "in_review") ||
            (resume === "awaiting_merge" && to === "merging");
          const expected =
            to !== "needs_you" &&
            (to === resume || FACTORY_TASK_TRANSITIONS[resume].includes(to)) &&
            !guarded;
          if (Exit.isSuccess(exit) !== expected) {
            mismatches.push(`needs_you(${resume}) → ${to}: ${failureReason(exit)}`);
          }
        }
      }
      expect(mismatches).toEqual([]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("moves a project where the table allows, running it only after split approval", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const store = yield* FactoryStore.FactoryStore;
      const mismatches: Array<string> = [];
      for (const approvedAt of [TIME, null]) {
        for (const from of PROJECT_STATES) {
          for (const to of PROJECT_STATES) {
            const project = {
              ...seedProject(`${from}-${to}-${approvedAt ?? "unapproved"}`, from),
              leadThreadId: null,
              splitApprovedAt: approvedAt,
            };
            yield* store.putProject(project);
            const exit = yield* Effect.exit(factory.transitionProject(project.id, to));
            // A project runs once its split is approved, and an approved split is never redone.
            const guarded =
              (to === "running" && approvedAt === null) ||
              (to === "splitting" && approvedAt !== null);
            if (Exit.isSuccess(exit) !== (canTransitionFactoryProject(from, to) && !guarded)) {
              mismatches.push(
                `${from} → ${to} (${approvedAt ?? "unapproved"}): ${failureReason(exit)}`,
              );
            }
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

  it.effect("reopens only a cancelled project, and moves tasks only in a live one", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const finished = yield* runningProject([{ key: "a" }]);
      const [finishedTask] = finished.taskIds;
      assert.isDefined(finishedTask);
      yield* factory.setTaskState({ taskId: finishedTask, action: "cancel" });
      yield* factory.transitionProject(finished.projectId, "done");
      // The engine would finish a reopened done project again at once; new work is a new project.
      const reopenDone = yield* Effect.exit(
        factory.setProjectState({ projectId: finished.projectId, action: "reopen" }),
      );
      assert.strictEqual(failureReason(reopenDone), "invalid_transition");
      const reopenTaskOfDone = yield* Effect.exit(
        factory.setTaskState({ taskId: finishedTask, action: "reopen" }),
      );
      assert.strictEqual(failureReason(reopenTaskOfDone), "invalid_transition");

      const stopped = yield* runningProject([{ key: "b" }]);
      const [openTask] = stopped.taskIds;
      assert.isDefined(openTask);
      yield* factory.setProjectState({ projectId: stopped.projectId, action: "cancel" });
      const cancelInCancelled = yield* Effect.exit(
        factory.setTaskState({ taskId: openTask, action: "cancel" }),
      );
      assert.strictEqual(failureReason(cancelInCancelled), "invalid_transition");
      yield* factory.setProjectState({ projectId: stopped.projectId, action: "reopen" });
      assert.strictEqual(
        (yield* factory.setTaskState({ taskId: openTask, action: "cancel" })).state,
        "cancelled",
      );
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

      // Full send: the server moves the approved task on, then records the merge it saw.
      yield* factory.transitionTask(taskId, "merging");
      yield* factory.recordMerge(taskId, "9f8e7d6");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      // The proof checker finds the merge commit in its task's state reason.
      const checking = yield* factory.status({ threadId: REVIEWER }, {});
      expect([
        checking.role,
        checking.task?.task.stateReason,
        checking.task?.task.mergeSha,
      ]).toEqual(["reviewer", "Merged as 9f8e7d6.", "9f8e7d6"]);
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
      const { projectId, taskIds } = yield* runningProject([{ key: "a" }], "start_full_stop");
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

      // The scheduler does not merge in the user's place.
      const bypass = yield* Effect.exit(factory.transitionTask(taskId, "merging"));
      assert.strictEqual(failureReason(bypass), "invalid_transition");

      yield* factory.answerAsk({ askId: mergeAsk.id, optionKey: "hold" });
      assert.strictEqual((yield* factory.getTask({ taskId })).task.state, "awaiting_merge");
      // Holding is not a dead end: the card comes back, and merge moves the task on, but not
      // while the project is paused.
      assert.strictEqual((yield* factory.reopenAsk({ askId: mergeAsk.id })).status, "open");
      yield* factory.setProjectState({ projectId, action: "pause" });
      const paused = yield* Effect.exit(
        factory.answerAsk({ askId: mergeAsk.id, optionKey: "merge" }),
      );
      assert.strictEqual(failureReason(paused), "invalid_transition");
      assert.strictEqual((yield* factory.getTask({ taskId })).task.state, "awaiting_merge");
      yield* factory.setProjectState({ projectId, action: "resume" });
      yield* factory.answerAsk({ askId: mergeAsk.id, optionKey: "merge" });
      assert.strictEqual((yield* factory.getTask({ taskId })).task.state, "merging");

      // The merge hit a conflict: rework, a new review, and a new card. The old card stays closed.
      yield* factory.leadSetTaskState(
        { threadId: LEAD },
        { taskId, state: "working", note: "Rebase conflict in the schema." },
      );
      yield* factory.submitResult(
        { threadId: WORKER },
        { pullRequestUrl: "https://example.test/pr/1", headSha: "rebased1", summary: "Rebased." },
      );
      yield* factory.transitionTask(taskId, "in_review");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      yield* factory.transitionTask(taskId, "awaiting_merge");
      const stale = yield* Effect.exit(factory.reopenAsk({ askId: mergeAsk.id }));
      assert.strictEqual(failureReason(stale), "invalid_transition");
      const cards = (yield* factory.getTask({ taskId })).asks.filter((ask) => ask.kind === "merge");
      expect(cards.map((ask) => ask.status)).toEqual(["answered", "open"]);

      // The user merges it on GitHub instead: that answers the card, and the proof starts.
      const merged = yield* factory.recordMerge(taskId, "fedcba9");
      expect([merged.state, merged.stateReason]).toEqual(["proving", "Merged as fedcba9."]);
      const after = (yield* factory.getTask({ taskId })).asks.filter((ask) => ask.kind === "merge");
      expect(after.map((ask) => ask.status)).toEqual(["answered", "withdrawn"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("redoes the split when asked, letting the new split reuse the old keys", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const store = yield* FactoryStore.FactoryStore;
      const project = yield* factory.createProject({
        document: { kind: "file", location: "/docs/design.md" },
        projectId: ProjectId.make("project:repo"),
      });
      yield* factory.setLeadThread(project.id, LEAD);
      const first = yield* factory.proposeTasks(
        { threadId: LEAD },
        { tasks: [{ ...proposal("schema"), complexity: "complex" }, proposal("api", ["schema"])] },
      );
      // The approval card shows complex work routed to the complex model.
      assert.strictEqual(first.tasks[0]?.modelRoute, opus.model);
      assert.isNotNull(first.askId);
      yield* factory.answerAsk({ askId: first.askId, optionKey: "redo", text: "Split smaller." });
      assert.strictEqual((yield* factory.getProject(project.id)).state, "splitting");
      expect(
        (yield* factory.listTasks(project.id)).map((task) => [task.state, task.superseded]),
      ).toEqual([
        ["cancelled", true],
        ["cancelled", true],
      ]);

      const second = yield* factory.proposeTasks(
        { threadId: LEAD },
        {
          tasks: [proposal("schema"), proposal("api", ["schema"])],
          summary: "Covers the API only. Leaves out the UI. Touches production data.",
        },
      );
      assert.isNotNull(second.askId);
      assert.notStrictEqual(second.askId, first.askId);
      assert.strictEqual(second.tasks[0]?.modelRoute, flash.model);
      const card = (yield* factory.snapshot).asks.find((ask) => ask.id === second.askId);
      expect(card?.body.startsWith("Covers the API only.")).toBe(true);
      expect((yield* factory.getProject(project.id)).splitSummary).toBe(
        "Covers the API only. Leaves out the UI. Touches production data.",
      );
      // The replaced card stays closed while the new one waits.
      assert.isNotNull(first.askId);
      const stale = yield* Effect.exit(factory.reopenAsk({ askId: first.askId }));
      assert.strictEqual(failureReason(stale), "invalid_transition");

      yield* factory.answerAsk({ askId: second.askId, optionKey: "start" });
      // The lead's status lists the split it runs, not the proposals it replaced.
      const seen = yield* factory.status({ threadId: LEAD }, {});
      expect(seen.tasks.map((task) => [task.key, task.state])).toEqual([
        ["schema", "queued"],
        ["api", "queued"],
      ]);
      const [schemaId, apiId] = second.tasks.map((task) => task.id);
      assert.isDefined(schemaId);
      assert.isDefined(apiId);
      const schema = (yield* factory.getTask({ taskId: schemaId })).task;
      yield* store.putTask({ ...schema, state: "done" });
      const tasks = yield* factory.listTasks(project.id);
      const api = tasks.find((task) => task.id === apiId);
      assert.isDefined(api);
      // The old, cancelled "schema" does not hide the new one that is done.
      expect(dependenciesDone(api, tasks)).toBe(true);

      // A replaced proposal never comes back.
      const [oldSchemaId] = first.tasks.map((task) => task.id);
      assert.isDefined(oldSchemaId);
      const reopened = yield* Effect.exit(
        factory.setTaskState({ taskId: oldSchemaId, action: "reopen" }),
      );
      assert.strictEqual(failureReason(reopened), "invalid_transition");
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
      const reopened = yield* factory.leadSetTaskState(
        { threadId: LEAD },
        { taskId, state: "queued", note: "Use the existing index instead." },
      );
      expect([
        reopened.state,
        reopened.modelRoute?.model,
        reopened.rejections,
        reopened.workerThreadId,
        reopened.result,
        reopened.stateReason,
      ]).toEqual(["queued", opus.model, 0, null, null, "Use the existing index instead."]);
      // The failed worker no longer holds the task.
      assert.deepStrictEqual(yield* factory.rolesOf(WORKER), []);

      // A fresh attempt on the stronger model gets the full number of reviews again, checked by
      // a reviewer outside its family.
      yield* factory.startAttempt(taskId, { threadId: WORKER_2, model: opus });
      yield* factory.submitResult(
        { threadId: WORKER_2 },
        { pullRequestUrl: "https://example.test/pr/2", headSha: "r4", summary: "." },
      );
      yield* factory.transitionTask(taskId, "in_review");
      const sameFamily = yield* Effect.exit(
        factory.startReview(taskId, { threadId: REVIEWER, model: opus }),
      );
      assert.strictEqual(failureReason(sameFamily), "invalid_request");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: neon });
      const again = yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "changes_requested", reasons: "round 4" },
      );
      expect([again.task.state, again.task.rejections]).toEqual(["changes_requested", 1]);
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
      yield* factory.transitionTask(taskId, "merging");
      yield* factory.recordMerge(taskId, "abc1234");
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
      const bypasses = [
        factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "working", note: "fix" }),
        factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "cancelled" }),
        factory.transitionTask(taskId, "proving"),
      ];
      for (const bypass of bypasses) {
        assert.strictEqual(failureReason(yield* Effect.exit(bypass)), "invalid_transition");
      }

      // The user has the lead look into it; the failed-proof card no longer applies.
      const [proofAsk] = proofAsks;
      assert.isDefined(proofAsk);
      yield* factory.answerAsk({ askId: proofAsk.id, optionKey: "investigate" });
      yield* factory.transitionTask(taskId, "working", { reason: "Investigating the 500." });
      const stale = yield* Effect.exit(factory.reopenAsk({ askId: proofAsk.id }));
      assert.strictEqual(failureReason(stale), "invalid_transition");

      // Ending the task withdraws what is still open.
      yield* factory.escalate(
        { threadId: LEAD },
        { taskId, kind: "approval", title: "Roll back?", body: "Roll back deploy 42." },
      );
      yield* factory.setTaskState({ taskId, action: "cancel" });
      expect(
        (yield* factory.getTask({ taskId })).asks.map((ask) => [ask.kind, ask.status]),
      ).toEqual([
        ["failed_proof", "answered"],
        ["approval", "withdrawn"],
      ]);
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
      const early = yield* Effect.exit(factory.transitionTask(b, "working"));
      assert.strictEqual(failureReason(early), "invalid_transition");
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

describe("Factory guards", () => {
  it.effect("lets the lead make only its own moves, and only while the project runs", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      // Before the user approves the split, nothing gets past it.
      const waiting = yield* proposedProject([{ key: "early" }], LEAD_2);
      const [early] = waiting.taskIds;
      assert.isDefined(early);
      const beforeApproval: ReadonlyArray<Effect.Effect<unknown, FactoryError>> = [
        factory.leadSetTaskState({ threadId: LEAD_2 }, { taskId: early, state: "queued" }),
        factory.transitionTask(early, "queued"),
        factory.setProjectState({ projectId: waiting.projectId, action: "resume" }),
        factory.setProjectState({ projectId: waiting.projectId, action: "reopen" }),
      ];
      for (const bypass of beforeApproval) {
        assert.strictEqual(failureReason(yield* Effect.exit(bypass)), "invalid_transition");
      }
      assert.strictEqual(
        (yield* factory.getProject(waiting.projectId)).state,
        "awaiting_split_approval",
      );
      // Cancelled before approval, it can only go back to splitting.
      yield* factory.setProjectState({ projectId: waiting.projectId, action: "cancel" });
      const resumed = yield* Effect.exit(
        factory.setProjectState({ projectId: waiting.projectId, action: "resume" }),
      );
      assert.strictEqual(failureReason(resumed), "invalid_transition");
      assert.strictEqual(
        (yield* factory.setProjectState({ projectId: waiting.projectId, action: "reopen" })).state,
        "splitting",
      );

      const { projectId, taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      const lead = (
        state: "in_review" | "proving" | "working",
        extra: { readonly note?: string } = {},
      ) => Effect.exit(factory.leadSetTaskState({ threadId: LEAD }, { taskId, state, ...extra }));
      yield* factory.startAttempt(taskId, { threadId: WORKER, model: flash });
      // Work reaches review only through the worker's submission and green checks.
      assert.strictEqual(failureReason(yield* lead("in_review")), "invalid_transition");
      yield* factory.submitResult(
        { threadId: WORKER },
        { pullRequestUrl: "https://example.test/pr/1", headSha: "abc123", summary: "Did it." },
      );
      assert.strictEqual(failureReason(yield* lead("in_review")), "invalid_transition");
      yield* factory.transitionTask(taskId, "in_review");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "inconclusive", reasons: "CI was down." },
      );
      // An inconclusive review is retried as a review, never skipped to the proof.
      assert.strictEqual(failureReason(yield* lead("proving")), "invalid_transition");
      const skipped = yield* Effect.exit(factory.transitionTask(taskId, "proving"));
      assert.strictEqual(failureReason(skipped), "invalid_transition");
      yield* factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "in_review" });
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });

      // The lead neither starts the proof nor sends work back without saying why.
      assert.strictEqual(failureReason(yield* lead("proving")), "invalid_transition");
      assert.strictEqual(failureReason(yield* lead("working")), "invalid_request");
      // The server merges; the proof starts only once it records the merge commit.
      yield* factory.transitionTask(taskId, "merging");
      assert.strictEqual(failureReason(yield* lead("proving")), "invalid_transition");
      const noCommit = yield* Effect.exit(factory.transitionTask(taskId, "proving"));
      assert.strictEqual(failureReason(noCommit), "invalid_transition");
      const badCommit = yield* Effect.exit(factory.recordMerge(taskId, "main"));
      assert.strictEqual(failureReason(badCommit), "invalid_request");
      // Paused, the lead waits too.
      yield* factory.setProjectState({ projectId, action: "pause" });
      const paused = yield* lead("working", { note: "The merge hit a conflict." });
      assert.strictEqual(failureReason(paused), "invalid_transition");
      yield* factory.setProjectState({ projectId, action: "resume" });
      const proving = yield* factory.recordMerge(taskId, "abc1234");
      expect([proving.state, proving.stateReason, proving.mergeSha]).toEqual([
        "proving",
        "Merged as abc1234.",
        "abc1234",
      ]);
      // A proof the checker could not finish is retried, still naming the commit.
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "inconclusive", reasons: "Staging was down." },
      );
      const retried = yield* factory.leadSetTaskState(
        { threadId: LEAD },
        { taskId, state: "proving", note: "Staging is back." },
      );
      assert.strictEqual(retried.stateReason, "Merged as abc1234. Staging is back.");
      const recordedTwice = yield* Effect.exit(factory.recordMerge(taskId, "abc1234"));
      assert.strictEqual(failureReason(recordedTwice), "invalid_transition");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "adds a follow-up task to a running project straight to the queue, with its reason",
    () =>
      Effect.gen(function* () {
        const factory = yield* Factory;
        const { projectId } = yield* runningProject([{ key: "a" }]);
        const add = (tasks: FactoryProposeTasksInput["tasks"]) =>
          factory.proposeTasks({ threadId: LEAD }, { tasks });
        const noReason = yield* Effect.exit(add([proposal("revert-a", ["a"])]));
        assert.strictEqual(failureReason(noReason), "invalid_request");
        const taken = yield* Effect.exit(add([{ ...proposal("a"), reason: "Again." }]));
        assert.strictEqual(failureReason(taken), "invalid_request");

        const added = yield* add([
          { ...proposal("revert-a", ["a"]), reason: "The after-merge proof of a failed." },
        ]);
        expect([added.askId, added.tasks.map((task) => task.state)]).toEqual([null, ["queued"]]);
        const [addedId] = added.tasks.map((task) => task.id);
        assert.isDefined(addedId);
        const task = (yield* factory.getTask({ taskId: addedId })).task;
        expect([task.addedAfterSplit, task.addedReason, task.dependsOn, task.ordinal]).toEqual([
          true,
          "The after-merge proof of a failed.",
          ["a"],
          1,
        ]);
        // No new split approval: the project keeps running.
        assert.strictEqual((yield* factory.getProject(projectId)).state, "running");
        const splitCards = (yield* factory.snapshot).asks.filter(
          (ask) => ask.kind === "split_approval" && ask.status === "open",
        );
        expect(splitCards).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a split whose tasks wait on each other or list a dependency twice", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const project = yield* factory.createProject({
        document: { kind: "file", location: "/docs/design.md" },
        projectId: ProjectId.make("project:repo"),
      });
      yield* factory.setLeadThread(project.id, LEAD);
      const splits = {
        loop: [proposal("x", ["y"]), proposal("y", ["z"]), proposal("z", ["x"])],
        repeated: [proposal("x"), proposal("y", ["x", "x"])],
        self: [proposal("x", ["x"])],
        unknown: [proposal("x", ["nope"])],
      };
      const reasons: Record<string, string> = {};
      for (const [name, tasks] of Object.entries(splits)) {
        reasons[name] = failureReason(
          yield* Effect.exit(factory.proposeTasks({ threadId: LEAD }, { tasks })),
        );
      }
      expect(Object.values(reasons)).toEqual(Array(4).fill("invalid_request"));
      // A task lists at most 100 dependencies.
      const many = Array.from({ length: 101 }, (_, index) => `k${index}`);
      const decoded = decodeProposeTasks({
        tasks: [proposal("x", many)],
      });
      expect(Exit.isFailure(decoded)).toBe(true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps each thread to one role and each review outside the worker's family", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { projectId, taskIds } = yield* runningProject([
        { key: "a" },
        { key: "b" },
        { key: "c" },
      ]);
      const [a, b, c] = taskIds;
      assert.isDefined(a);
      assert.isDefined(b);
      assert.isDefined(c);
      const other = yield* factory.createProject({
        document: { kind: "file", location: "/docs/other.md" },
        projectId: ProjectId.make("project:repo"),
      });
      yield* factory.startAttempt(a, { threadId: WORKER, model: flash });
      const badUrl = yield* Effect.exit(
        factory.submitResult(
          { threadId: WORKER },
          { pullRequestUrl: "javascript:alert(1)", headSha: "abc", summary: "x" },
        ),
      );
      assert.strictEqual(failureReason(badUrl), "invalid_request");
      yield* factory.submitResult(
        { threadId: WORKER },
        { pullRequestUrl: "https://example.test/pr/1", headSha: "abc", summary: "x" },
      );
      yield* factory.transitionTask(a, "in_review");
      yield* factory.startAttempt(b, { threadId: WORKER_2, model: flash });
      yield* factory.submitResult(
        { threadId: WORKER_2 },
        { pullRequestUrl: "https://example.test/pr/2", headSha: "def", summary: "y" },
      );
      yield* factory.transitionTask(b, "in_review");
      yield* factory.startReview(a, { threadId: REVIEWER, model: opus });

      const duplicateOptions = [
        { key: "x", label: "X" },
        { key: "x", label: "Also X" },
      ];
      const refusals: Record<string, Effect.Effect<unknown, FactoryError>> = {
        "the lead works a task": factory.startAttempt(c, { threadId: LEAD, model: flash }),
        "a worker takes a second task": factory.startAttempt(c, { threadId: WORKER, model: flash }),
        "a GPT model reviews": factory.startReview(b, { threadId: STRANGER, model: astra }),
        "the worker's family reviews": factory.startReview(b, {
          threadId: STRANGER,
          model: model("gateway", "deepseek-v4-pro"),
        }),
        "the worker reviews itself": factory.startReview(b, { threadId: WORKER_2, model: opus }),
        "the lead reviews": factory.startReview(b, { threadId: LEAD, model: opus }),
        "a reviewer takes a second task": factory.startReview(b, {
          threadId: REVIEWER,
          model: opus,
        }),
        "a worker leads a project": factory.setLeadThread(other.id, WORKER),
        "a lead leads two projects": factory.setLeadThread(other.id, LEAD),
        "an ask names another project's task": factory.openAsk({
          projectId: other.id,
          taskId: a,
          kind: "approval",
          title: "Deploy?",
          body: "Deploy a.",
          options: [],
          recommended: null,
        }),
        "a decision repeats an option": factory.openAsk({
          projectId,
          taskId: null,
          kind: "decision",
          title: "Which?",
          body: "Pick one.",
          options: duplicateOptions,
          recommended: null,
        }),
        "the lead repeats an option": factory.escalate(
          { threadId: LEAD },
          { kind: "decision", title: "Which?", body: "Pick one.", options: duplicateOptions },
        ),
      };
      const reasons: Record<string, string> = {};
      for (const [name, call] of Object.entries(refusals)) {
        reasons[name] = failureReason(yield* Effect.exit(call));
      }
      expect(reasons).toEqual(
        Object.fromEntries(Object.keys(refusals).map((name) => [name, "invalid_request"])),
      );
      // A reviewer from another family, holding no other role, is fine.
      const reviewed = yield* factory.startReview(b, { threadId: STRANGER, model: neon });
      assert.strictEqual(reviewed.reviewerThreadId, STRANGER);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lists friction since an instant, however the time is written", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      yield* TestClock.adjust("500 millis");
      yield* factory.reportFriction({
        threadId: null,
        model: null,
        input: { description: "The install waited on a lock." },
      });
      const count = (since: string) =>
        factory.listFriction({ since }).pipe(Effect.map((result) => result.reports.length));
      expect([
        yield* count("1970-01-01T00:00:00Z"),
        yield* count("1970-01-01T05:00:00+05:00"),
        yield* count("1970-01-01T00:00:01Z"),
      ]).toEqual([1, 1, 0]);
      assert.strictEqual(failureReason(yield* Effect.exit(count("not-a-date"))), "invalid_request");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("streams a snapshot of every project, then changes without attempts or verdicts", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const first = yield* runningProject([{ key: "a" }]);
      yield* runningProject([{ key: "b" }], "start", LEAD_2);
      const ready = yield* Deferred.make<void>();
      const fiber = yield* factory.subscribe.pipe(
        Stream.tap((item) =>
          item.kind === "snapshot" ? Deferred.succeed(ready, undefined) : Effect.void,
        ),
        Stream.takeUntil((item) => item.kind === "friction"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(ready);
      const [taskId] = first.taskIds;
      assert.isDefined(taskId);
      yield* intoReview(taskId);
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      yield* factory.reportFriction({ threadId: null, model: null, input: { description: "end" } });
      const [snapshot, ...changes] = yield* Fiber.join(fiber);
      assert(snapshot?.kind === "snapshot");
      expect(snapshot.snapshot.tasks.map((task) => task.key).sort()).toEqual(["a", "b"]);
      const kinds = changes.map((change) => change.kind);
      expect(kinds.filter((kind) => kind === "attempt" || kind === "verdict")).toEqual([]);
      expect(kinds.filter((kind) => kind === "task").length).toBeGreaterThan(0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lets go of threads another project took while this one was closed", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const first = yield* runningProject([{ key: "a" }, { key: "b" }]);
      const [a, b] = first.taskIds;
      assert.isDefined(a);
      assert.isDefined(b);
      yield* factory.startAttempt(a, { threadId: WORKER, model: flash });
      yield* factory.startAttempt(b, { threadId: WORKER_2, model: flash });
      yield* factory.submitResult(
        { threadId: WORKER_2 },
        { pullRequestUrl: "https://example.test/pr/2", headSha: "b1", summary: "b" },
      );
      yield* factory.transitionTask(b, "in_review");
      yield* factory.startReview(b, { threadId: REVIEWER, model: opus });
      yield* factory.setProjectState({ projectId: first.projectId, action: "cancel" });

      // While it is closed, another project takes its lead, a worker and the reviewer.
      const second = yield* runningProject([{ key: "c" }, { key: "d" }]);
      const [c, d] = second.taskIds;
      assert.isDefined(c);
      assert.isDefined(d);
      yield* factory.startAttempt(c, { threadId: WORKER, model: flash });
      yield* factory.startAttempt(d, { threadId: STRANGER, model: flash });
      yield* factory.submitResult(
        { threadId: STRANGER },
        { pullRequestUrl: "https://example.test/pr/4", headSha: "d1", summary: "d" },
      );
      yield* factory.transitionTask(d, "in_review");
      yield* factory.startReview(d, { threadId: REVIEWER, model: opus });

      const reopened = yield* factory.setProjectState({
        projectId: first.projectId,
        action: "reopen",
      });
      assert.isNull(reopened.leadThreadId);
      const projectsOf = (thread: ThreadId) =>
        factory.rolesOf(thread).pipe(Effect.map((all) => all.map((binding) => binding.projectId)));
      expect([
        yield* projectsOf(LEAD),
        yield* projectsOf(WORKER),
        yield* projectsOf(REVIEWER),
        yield* projectsOf(WORKER_2),
      ]).toEqual([[second.projectId], [second.projectId], [second.projectId], [first.projectId]]);
      // The task that lost its worker waits for a new one; the one that lost its reviewer waits
      // for another review.
      const lostWorker = (yield* factory.getTask({ taskId: a })).task;
      expect([lostWorker.state, lostWorker.workerThreadId, lostWorker.stateReason]).toEqual([
        "queued",
        null,
        "Its worker thread now works in another project.",
      ]);
      const lostReviewer = (yield* factory.getTask({ taskId: b })).task;
      expect([
        lostReviewer.state,
        lostReviewer.reviewerThreadId,
        lostReviewer.workerThreadId,
      ]).toEqual(["in_review", null, WORKER_2]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("retries an inconclusive check at the stage it came from, even without a verdict", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* intoReview(taskId);
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      yield* factory.transitionTask(taskId, "merging");
      yield* factory.recordMerge(taskId, "cafebabe");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "changes_requested", reasons: "Still 500s." },
      );
      const proofCard = (yield* factory.getTask({ taskId })).asks.find(
        (ask) => ask.kind === "failed_proof",
      );
      assert.isDefined(proofCard);
      yield* factory.answerAsk({ askId: proofCard.id, optionKey: "investigate" });

      // The rework is a new pull request: the old merge no longer describes it.
      const rework = yield* factory.transitionTask(taskId, "working", { reason: "Fix the 500." });
      assert.isNull(rework.mergeSha ?? null);
      yield* factory.submitResult(
        { threadId: WORKER },
        { pullRequestUrl: "https://example.test/pr/2", headSha: "r2", summary: "Fixed." },
      );
      yield* factory.transitionTask(taskId, "in_review");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      // The reviewer stalls, and the scheduler gives up on it without a verdict.
      const stalled = yield* factory.transitionTask(taskId, "review_inconclusive", {
        reason: "The reviewer stopped answering.",
      });
      assert.strictEqual(stalled.inconclusiveStage, "review");
      // So it is retried as a review: the unreviewed, unmerged rework never skips to a proof.
      const skipped = yield* Effect.exit(
        factory.leadSetTaskState({ threadId: LEAD }, { taskId, state: "proving" }),
      );
      assert.strictEqual(failureReason(skipped), "invalid_transition");
      const retried = yield* factory.leadSetTaskState(
        { threadId: LEAD },
        { taskId, state: "in_review", note: "A fresh reviewer." },
      );
      expect([retried.state, retried.inconclusiveStage]).toEqual(["in_review", null]);
      // The lead may also send an inconclusive check back to the worker.
      yield* factory.transitionTask(taskId, "review_inconclusive", { reason: "Stalled again." });
      const back = yield* factory.leadSetTaskState(
        { threadId: LEAD },
        { taskId, state: "working", note: "Add logs so the reviewer can check it." },
      );
      assert.strictEqual(back.state, "working");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lets the lead retry a failed proof the user asked it to investigate", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* intoReview(taskId);
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      yield* factory.transitionTask(taskId, "merging");
      yield* factory.recordMerge(taskId, "cafebabe");
      yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
      yield* factory.recordVerdict(
        { threadId: REVIEWER },
        { verdict: "changes_requested", reasons: "The page still 500s." },
      );
      const card = (yield* factory.getTask({ taskId })).asks.find(
        (ask) => ask.kind === "failed_proof",
      );
      assert.isDefined(card);
      yield* factory.answerAsk({ askId: card.id, optionKey: "investigate" });
      // The scheduler hands the failed proof to the lead as an inconclusive proof.
      const handed = yield* factory.transitionTask(taskId, "review_inconclusive", {
        reason: "After the failed proof the user chose: investigate",
      });
      assert.strictEqual(handed.inconclusiveStage, "proof");
      const retried = yield* factory.leadSetTaskState(
        { threadId: LEAD },
        { taskId, state: "proving", note: "The cache was stale; check again." },
      );
      expect([retried.state, retried.stateReason]).toEqual([
        "proving",
        "Merged as cafebabe. The cache was stale; check again.",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("frees a reviewer as soon as its task moves on without a verdict", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }, { key: "b" }]);
      const [a, b] = taskIds;
      assert.isDefined(a);
      assert.isDefined(b);
      yield* intoReview(a);
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      yield* factory.transitionTask(a, "merging");
      yield* factory.recordMerge(a, "abc1234");
      yield* factory.startReview(a, { threadId: REVIEWER, model: opus });
      const moved = yield* factory.transitionTask(a, "working", { reason: "The proof hung." });
      expect([moved.reviewerThreadId, moved.reviewerModel]).toEqual([null, null]);
      assert.deepStrictEqual(yield* factory.rolesOf(REVIEWER), []);
      // The thread is free to review another task.
      yield* factory.startAttempt(b, { threadId: WORKER_2, model: flash });
      yield* factory.submitResult(
        { threadId: WORKER_2 },
        { pullRequestUrl: "https://example.test/pr/2", headSha: "b1", summary: "b" },
      );
      yield* factory.transitionTask(b, "in_review");
      const reviewing = yield* factory.startReview(b, { threadId: REVIEWER, model: opus });
      assert.strictEqual(reviewing.reviewerThreadId, REVIEWER);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps one failed-proof card open per task", () =>
    Effect.gen(function* () {
      const factory = yield* Factory;
      const { taskIds } = yield* runningProject([{ key: "a" }]);
      const [taskId] = taskIds;
      assert.isDefined(taskId);
      yield* intoReview(taskId);
      yield* factory.recordVerdict({ threadId: REVIEWER }, { verdict: "approve", reasons: "ok" });
      yield* factory.transitionTask(taskId, "merging");
      yield* factory.recordMerge(taskId, "abc1234");
      const failProof = Effect.gen(function* () {
        yield* factory.startReview(taskId, { threadId: REVIEWER, model: opus });
        yield* factory.recordVerdict(
          { threadId: REVIEWER },
          { verdict: "changes_requested", reasons: "Still broken." },
        );
        const cards = (yield* factory.getTask({ taskId })).asks.filter(
          (ask) => ask.kind === "failed_proof" && ask.status === "open",
        );
        assert.strictEqual(cards.length, 1);
        return cards[0];
      });
      const first = yield* failProof;
      assert.isDefined(first);
      yield* factory.answerAsk({ askId: first.id, optionKey: "retry" });
      yield* factory.transitionTask(taskId, "proving", { reason: "The user asked to retry." });
      yield* failProof;
      const reopened = yield* Effect.exit(factory.reopenAsk({ askId: first.id }));
      assert.strictEqual(failureReason(reopened), "invalid_transition");
    }).pipe(Effect.provide(layer)),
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

  it.effect("hands out roles only while a project lives, and rebuilds them on reopen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-factory-roles-" });
      const filename = `${dir}/statev2.sqlite`;

      const projectId = yield* Effect.gen(function* () {
        const factory = yield* Factory;
        const { projectId, taskIds } = yield* runningProject([{ key: "a" }]);
        const [taskId] = taskIds;
        assert.isDefined(taskId);
        yield* factory.startAttempt(taskId, { threadId: WORKER, model: flash });
        const progress = factory.postProgress({ threadId: WORKER }, { note: "halfway" });

        // Paused: the worker keeps its role but cannot act until the project resumes.
        yield* factory.setProjectState({ projectId, action: "pause" });
        expect((yield* factory.rolesOf(WORKER)).map((binding) => binding.role)).toEqual(["worker"]);
        assert.strictEqual(failureReason(yield* Effect.exit(progress)), "invalid_transition");
        yield* factory.setProjectState({ projectId, action: "resume" });
        yield* progress;

        // Cancelled: nobody holds a role in it.
        yield* factory.setProjectState({ projectId, action: "cancel" });
        expect([yield* factory.rolesOf(WORKER), yield* factory.rolesOf(LEAD)]).toEqual([[], []]);
        assert.strictEqual(failureReason(yield* Effect.exit(progress)), "not_your_role");
        return projectId;
      }).pipe(Effect.provide(layerFor(filename)));

      // After a restart, reopening hands the roles back from the saved rows.
      yield* Effect.gen(function* () {
        const factory = yield* Factory;
        assert.deepStrictEqual(yield* factory.rolesOf(WORKER), []);
        yield* factory.setProjectState({ projectId, action: "reopen" });
        expect((yield* factory.rolesOf(WORKER)).map((binding) => binding.role)).toEqual(["worker"]);
        expect((yield* factory.rolesOf(LEAD)).map((binding) => binding.role)).toEqual(["lead"]);
        const submitted = yield* factory.submitResult(
          { threadId: WORKER },
          { pullRequestUrl: "https://example.test/pr/1", headSha: "abc", summary: "Done." },
        );
        assert.strictEqual(submitted.state, "awaiting_checks");
      }).pipe(Effect.provide(layerFor(filename)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
