import { describe, expect, it } from "vite-plus/test";

import {
  factoryDocumentFromInput,
  factoryFloorState,
  factoryProjectActions,
  factoryTaskActions,
  factoryTaskChecks,
  factoryTaskReview,
  groupFriction,
  groupTasksByProject,
  heldMergeAsk,
  httpUrlOrNull,
} from "./factoryBoard.logic";
import {
  factoryAsk,
  factoryProject,
  factoryTask,
  factoryView,
  frictionReport,
  model,
  pullRequestResult,
} from "./factoryBoard.testData";

const ids = (items: ReadonlyArray<{ readonly id: string }>) => items.map((item) => item.id);

describe("factoryFloorState", () => {
  it("puts each task at the station of its state and keeps its id as it moves", () => {
    const view = factoryView({
      projects: [
        factoryProject("shop", "running"),
        factoryProject("draft", "awaiting_split_approval"),
      ],
      tasks: [
        factoryTask("shop", "inbox", "queued"),
        factoryTask("shop", "desk", "working"),
        factoryTask("shop", "ci", "awaiting_checks", { result: pullRequestResult(1) }),
        factoryTask("shop", "review", "in_review", {
          reviewerModel: model("claude-opus-5-5"),
        }),
        factoryTask("shop", "merge", "awaiting_merge", { result: pullRequestResult(2) }),
        factoryTask("shop", "dock", "proving", { result: pullRequestResult(3) }),
        factoryTask("shop", "shipped", "done"),
        factoryTask("shop", "stuck", "needs_you", { resumeState: "working" }),
        factoryTask("draft", "proposal", "proposed"),
      ],
      asks: [
        factoryAsk("ask:split", "draft"),
        factoryAsk("ask:stuck", "shop", {
          kind: "decision",
          taskId: factoryTask("shop", "stuck", "needs_you").id,
        }),
        factoryAsk("ask:merge", "shop", {
          kind: "merge",
          taskId: factoryTask("shop", "merge", "awaiting_merge").id,
        }),
      ],
      friction: [
        frictionReport("friction:1", "The build box was slow", "2026-12-18T20:00:00.000Z"),
      ],
    });
    const floor = factoryFloorState(view, { maxWorkers: 3, freeSeatTitle: "free" });
    expect(ids(floor.queued)).toEqual(["shop:inbox", "draft:proposal"]);
    expect(ids(floor.working)).toEqual(["shop:desk", "shop:ci"]);
    expect(floor.reviewing).toEqual([
      { id: "shop:review", title: "review", model: "claude-opus-5-5" },
    ]);
    // A task's own ask does not add a second robot; the split approval has no task.
    expect(ids(floor.needsYou)).toEqual(["shop:merge", "shop:stuck", "ask:split"]);
    expect(ids(floor.shipping)).toEqual(["shop:dock"]);
    expect(ids(floor.friction)).toEqual(["friction:1"]);
    expect(ids(floor.idle)).toEqual(["factory-free-seat:0"]);
  });

  it("sends a paused project's unfinished tasks to the break room and leaves ended ones off", () => {
    const view = factoryView({
      projects: [factoryProject("paused", "paused"), factoryProject("gone", "cancelled")],
      tasks: [
        factoryTask("paused", "a", "working"),
        factoryTask("paused", "shipped", "done"),
        factoryTask("paused", "dropped", "cancelled"),
        factoryTask("paused", "broke", "failed"),
        factoryTask("gone", "b", "working"),
      ],
      asks: [factoryAsk("ask:paused", "paused", { kind: "decision" })],
    });
    const floor = factoryFloorState(view, { maxWorkers: 0, freeSeatTitle: "free" });
    expect(ids(floor.idle)).toEqual(["paused:a"]);
    expect(floor.working).toEqual([]);
    // A paused project's asks wait, as they do in CTO mode.
    expect(floor.needsYou).toEqual([]);
  });

  it("keeps a held merge at the dock, out of the manager's office, until its card is reopened", () => {
    const task = factoryTask("shop", "merge", "awaiting_merge", { result: pullRequestResult(1) });
    const held = factoryAsk("ask:merge", "shop", {
      kind: "merge",
      taskId: task.id,
      status: "answered",
      answer: { optionKey: "hold", text: null, by: "user", at: "2026-12-18T20:05:00.000Z" },
    });
    const projects = [factoryProject("shop", "running")];
    const heldFloor = factoryFloorState(factoryView({ projects, tasks: [task], asks: [held] }), {
      maxWorkers: 0,
      freeSeatTitle: "free",
    });
    expect(ids(heldFloor.shipping)).toEqual(["shop:merge"]);
    expect(heldFloor.needsYou).toEqual([]);
    expect(heldMergeAsk(task, [held], "running")).toBe(held);
    // The server brings a held card back only while the project runs.
    expect(heldMergeAsk(task, [held], "paused")).toBeNull();
    expect(heldMergeAsk(task, [held], "cancelled")).toBeNull();

    const reopened = { ...held, status: "open" as const, answer: null };
    const reopenedFloor = factoryFloorState(
      factoryView({ projects, tasks: [task], asks: [reopened] }),
      { maxWorkers: 0, freeSeatTitle: "free" },
    );
    expect(ids(reopenedFloor.needsYou)).toEqual(["shop:merge"]);
    expect(heldMergeAsk(task, [reopened], "running")).toBeNull();
  });
});

describe("the moves a project or task offers", () => {
  it.each([
    ["splitting", ["cancel"]],
    ["awaiting_split_approval", ["cancel"]],
    ["running", ["pause", "cancel"]],
    ["paused", ["resume", "cancel"]],
    ["done", []],
    ["cancelled", ["reopen"]],
  ] as const)("a %s project offers %j", (state, actions) => {
    expect(factoryProjectActions(state)).toEqual(actions);
  });

  it("offers task moves only where the server takes them", () => {
    const failed = factoryTask("shop", "a", "failed");
    const working = factoryTask("shop", "w", "working");
    expect(factoryTaskActions(failed, "running")).toEqual(["reopen"]);
    expect(factoryTaskActions(failed, "paused")).toEqual(["reopen"]);
    expect(factoryTaskActions(failed, "awaiting_split_approval")).toEqual([]);
    expect(factoryTaskActions(factoryTask("shop", "b", "proposed"), "splitting")).toEqual([
      "cancel",
    ]);
    expect(factoryTaskActions(factoryTask("shop", "c", "done"), "running")).toEqual([]);
    // A done or cancelled project takes no task moves; reopen a cancelled project first.
    expect(factoryTaskActions(failed, "done")).toEqual([]);
    expect(factoryTaskActions(failed, "cancelled")).toEqual([]);
    expect(factoryTaskActions(working, "cancelled")).toEqual([]);
  });
});

describe("groupTasksByProject", () => {
  it("hands back the same array for a project none of whose tasks changed", () => {
    const a1 = factoryTask("a", "one", "working", { ordinal: 1 });
    const a0 = factoryTask("a", "zero", "queued", { ordinal: 0 });
    const b0 = factoryTask("b", "zero", "working");
    const first = groupTasksByProject(factoryView({ tasks: [a1, a0, b0] }).tasks, new Map());
    expect(ids(first.get(a0.projectId) ?? [])).toEqual(["a:zero", "a:one"]);

    const b0Moved = { ...b0, state: "awaiting_checks" as const };
    const second = groupTasksByProject(factoryView({ tasks: [a1, a0, b0Moved] }).tasks, first);
    expect(second.get(a0.projectId)).toBe(first.get(a0.projectId));
    expect(second.get(b0.projectId)).not.toBe(first.get(b0.projectId));
  });

  it("leaves out proposals a later split replaced", () => {
    const replaced = factoryTask("a", "old", "cancelled", { superseded: true });
    const kept = factoryTask("a", "new", "proposed");
    const grouped = groupTasksByProject(factoryView({ tasks: [replaced, kept] }).tasks, new Map());
    expect(ids(grouped.get(kept.projectId) ?? [])).toEqual(["a:new"]);
  });
});

describe("task row summaries", () => {
  it("reads checks and the latest verdict from where the task stopped", () => {
    const waiting = factoryTask("shop", "a", "awaiting_checks", { result: pullRequestResult(1) });
    expect(factoryTaskChecks(waiting)).toBe("pending");
    expect(factoryTaskReview(waiting)).toBeNull();

    const rejected = factoryTask("shop", "b", "changes_requested", {
      result: pullRequestResult(2),
      stateReason: "The migration has no down step.",
    });
    expect(factoryTaskChecks(rejected)).toBe("passing");
    expect(factoryTaskReview(rejected)).toEqual({
      kind: "changes_requested",
      reasons: "The migration has no down step.",
    });

    // Waiting on the user mid-proof still shows the proof stage and the green checks.
    const stuck = factoryTask("shop", "c", "needs_you", {
      resumeState: "proving",
      result: pullRequestResult(3),
    });
    expect(factoryTaskChecks(stuck)).toBe("passing");
    expect(factoryTaskReview(stuck)).toEqual({ kind: "proving" });

    // Back with the worker after red checks: the factory no longer vouches for the checks.
    const reworking = factoryTask("shop", "d", "working", {
      result: pullRequestResult(4),
      stateReason: "typecheck failed",
    });
    expect(factoryTaskChecks(reworking)).toBeNull();
    expect(factoryTaskReview(reworking)).toBeNull();
  });
});

describe("groupFriction", () => {
  it("folds reports that differ only in case, numbers and punctuation, newest group first", () => {
    const groups = groupFriction([
      frictionReport("f1", "Waited 40s for the build box.", "2026-12-18T20:00:00.000Z"),
      frictionReport("f2", "The playbook skipped the lint step", "2026-12-18T20:05:00.000Z"),
      frictionReport("f3", "waited 95s for the build box", "2026-12-18T20:10:00.000Z"),
    ]);
    expect(groups.map((group) => ids(group.reports))).toEqual([["f3", "f1"], ["f2"]]);
  });
});

describe("links from agent text", () => {
  it("only turns web addresses into links", () => {
    expect(httpUrlOrNull("https://github.com/example/shop/pull/1")).toBe(
      "https://github.com/example/shop/pull/1",
    );
    expect(httpUrlOrNull("javascript:alert(1)")).toBeNull();
    expect(httpUrlOrNull("/Users/me/design.md")).toBeNull();
    expect(factoryDocumentFromInput(" https://docs.example.com/plan ")).toEqual({
      kind: "url",
      location: "https://docs.example.com/plan",
    });
    expect(factoryDocumentFromInput("~/docs/plan.md")).toEqual({
      kind: "file",
      location: "~/docs/plan.md",
    });
    expect(factoryDocumentFromInput("   ")).toBeNull();
  });
});
