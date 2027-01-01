import { RunId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  completedQuietRunIds,
  foldableQuietRunIds,
  quietFoldableTurnItem,
  quietRunStreaks,
  quietRunsFoldLabel,
  quietRunsScheduledTaskId,
  type QuietRunItem,
} from "./quietRuns.ts";

const run = (
  id: string,
  ordinal: number,
  status: OrchestrationV2RunStatus = "completed",
  quiet?: true,
) => ({
  id: RunId.make(id),
  ordinal,
  status,
  ...(quiet ? { quiet } : {}),
});

const shown = (id: string) => ({
  runId: RunId.make(id),
  status: "completed" as const,
  requestedAt: "2026-12-04T00:00:00.000Z",
  completedAt: "2026-12-04T00:00:30.000Z",
});

const ids = (set: ReadonlySet<RunId>) => [...set].toSorted();
const TASK_ID = ScheduledTaskId.make("survey-check");

describe("completedQuietRunIds", () => {
  it("counts runs marked quiet once they complete, not while they still work", () => {
    const runs = [
      run("news", 1),
      run("quiet-1", 2, "completed", true),
      run("quiet-2", 3, "completed", true),
      run("marked-mid-turn", 4, "running", true),
    ];
    expect(ids(completedQuietRunIds([...runs, run("news-2", 5)], null))).toEqual([
      "quiet-1",
      "quiet-2",
    ]);
  });

  it("keeps the newest completed run in view, even while the next check runs", () => {
    const runs = [
      run("quiet-1", 1, "completed", true),
      run("quiet-2", 2, "completed", true),
      run("next", 3, "running"),
    ];
    expect(ids(completedQuietRunIds(runs, null))).toEqual(["quiet-1"]);
  });

  it("reads runs recorded before runs kept their own mark from the thread's quiet streak", () => {
    const runs = [
      run("old-quiet", 1),
      run("news", 2),
      run("quiet-1", 3),
      run("quiet-2", 4),
      run("news-2", 5),
    ];
    expect(
      ids(completedQuietRunIds(runs, { runId: RunId.make("quiet-2"), shownRun: shown("news") })),
    ).toEqual(["quiet-1", "quiet-2"]);
    // A first run that was quiet has no shown run: everything up to the record is the streak.
    expect(
      ids(
        completedQuietRunIds([run("quiet-1", 1), run("quiet-2", 2), run("news", 3)], {
          runId: RunId.make("quiet-2"),
          shownRun: null,
        }),
      ),
    ).toEqual(["quiet-1", "quiet-2"]);
  });

  it("keeps the legacy streak to the recorded run when the shown run is not loaded", () => {
    const runs = [run("quiet-1", 7), run("quiet-2", 8), run("news", 9)];
    expect(
      ids(completedQuietRunIds(runs, { runId: RunId.make("quiet-2"), shownRun: shown("gone") })),
    ).toEqual(["quiet-2"]);
  });
});

describe("foldableQuietRunIds", () => {
  const scheduled = { role: "user", text: "Check Gmail.", scheduledTaskId: TASK_ID } as const;
  const typed = { role: "user", text: "Marina sent the link, summarize it." } as const;
  const item = (runId: string, fields: Omit<QuietRunItem, "runId"> = {}): QuietRunItem => ({
    runId: RunId.make(runId),
    ...fields,
  });
  const foldable = (...items: QuietRunItem[]) =>
    ids(
      foldableQuietRunIds(
        items,
        (entry) => entry,
        new Set(items.flatMap((entry) => (entry.runId === null ? [] : [entry.runId]))),
      ),
    );

  it("folds a run one automated prompt started, followed only by finished replies and work", () => {
    expect(
      foldable(item("quiet", { prompt: scheduled }), item("quiet", { foldable: true })),
    ).toEqual(["quiet"]);
  });

  const woken = (
    runId: string,
    source: NonNullable<QuietRunItem["notification"]>["source"],
    outcome: NonNullable<QuietRunItem["notification"]>["outcome"] = "updated",
  ) => [item(runId, { notification: { source, outcome } }), item(runId, { foldable: true })];

  it("folds a quiet run a background notification started", () => {
    expect(foldable(...woken("watch", { kind: "monitor" }))).toEqual(["watch"]);
  });

  it("keeps a quiet run a subagent's result started in view", () => {
    expect(
      foldable(
        ...woken("handoff", { kind: "delegated_task", taskIds: [] }),
        ...woken("native", { kind: "subagent" }),
      ),
    ).toEqual([]);
  });

  it("keeps a quiet run in view when its wake batches a subagent's result with other work", () => {
    expect(
      foldable(
        ...woken("batch", { kind: "background_task", includesSubagent: true }, "completed"),
        ...woken("commands", { kind: "background_task" }, "completed"),
      ),
    ).toEqual(["commands"]);
  });

  it("keeps a quiet run a failed watch or the user's Resume started in view", () => {
    expect(
      foldable(
        ...woken("failed", { kind: "command" }, "failed"),
        ...woken("resume", { kind: "system" }),
        ...woken("stopped", { kind: "command" }, "cancelled"),
      ),
    ).toEqual(["stopped"]);
  });

  it("keeps a run in view when a person steered it or started it", () => {
    expect(
      foldable(
        item("steered", { prompt: scheduled }),
        item("steered", { prompt: typed }),
        item("typed", { prompt: typed }),
      ),
    ).toEqual([]);
  });

  it("keeps the run a person's message follows in view, since the message may answer it", () => {
    expect(
      foldable(
        ...woken("older", { kind: "monitor" }),
        ...woken("asked", { kind: "monitor" }),
        item("answer", { prompt: typed }),
      ),
    ).toEqual(["older"]);
  });

  it("keeps the answered run in view when the person's message also switched the provider", () => {
    // The switch records a handoff in the new run, ahead of the message.
    expect(
      foldable(
        ...woken("older", { kind: "monitor" }),
        ...woken("asked", { kind: "monitor" }),
        item("answer"),
        item("answer", { prompt: typed }),
      ),
    ).toEqual(["older"]);
  });

  it("folds the run before one automation started, even when a person steered that later run", () => {
    expect(
      foldable(
        ...woken("quiet", { kind: "monitor" }),
        item("steered", { prompt: scheduled }),
        item("steered", { prompt: typed }),
      ),
    ).toEqual(["quiet"]);
  });

  it("keeps a run in view when the automation sent it a second message", () => {
    expect(
      foldable(item("quiet", { prompt: scheduled }), item("quiet", { prompt: scheduled })),
    ).toEqual([]);
  });

  it("keeps a run in view when anything but a finished reply or work follows its prompt", () => {
    expect(foldable(item("card", { prompt: scheduled }), item("card"))).toEqual([]);
  });

  it("keeps a run in view when its prompt is not loaded", () => {
    // A history page that starts inside the run holds only its tail.
    expect(foldable(item("tail", { foldable: true }), item("tail", { foldable: true }))).toEqual(
      [],
    );
    expect(foldable(item("late", { foldable: true }), item("late", { prompt: scheduled }))).toEqual(
      [],
    );
  });
});

describe("quietFoldableTurnItem", () => {
  it("accepts finished tool work and thinking, and nothing else", () => {
    expect(quietFoldableTurnItem({ type: "command_execution", status: "completed" })).toBe(true);
    expect(quietFoldableTurnItem({ type: "dynamic_tool", status: "failed" })).toBe(true);
    expect(quietFoldableTurnItem({ type: "reasoning", status: "completed" })).toBe(true);
    expect(quietFoldableTurnItem({ type: "reasoning", status: "running" })).toBe(false);
    expect(quietFoldableTurnItem({ type: "command_execution", status: "waiting" })).toBe(false);
    expect(quietFoldableTurnItem({ type: "approval_request", status: "pending" })).toBe(false);
    expect(quietFoldableTurnItem({ type: "approval_request", status: "completed" })).toBe(false);
    expect(quietFoldableTurnItem({ type: "user_input_request", status: "completed" })).toBe(false);
    expect(quietFoldableTurnItem({ type: "subagent", status: "completed" })).toBe(false);
    expect(quietFoldableTurnItem({ type: "proposed_plan", status: "completed" })).toBe(false);
    expect(quietFoldableTurnItem({ type: "error", status: "completed" })).toBe(false);
  });

  it("accepts a to-do list only once every step is done", () => {
    const todo = (...steps: Array<"pending" | "running" | "completed">) =>
      quietFoldableTurnItem({
        type: "todo_list",
        status: "completed",
        steps: steps.map((status) => ({ status })),
      });
    expect(todo("completed", "completed")).toBe(true);
    expect(todo("completed", "running")).toBe(false);
    expect(todo("completed", "pending")).toBe(false);
  });
});

describe("quietRunStreaks", () => {
  // Each item is one timeline row of a run: its prompt, work and reply.
  const items = (...runIds: Array<string | null>) => runIds;
  const runIdOf = (item: string | null) => (item === null ? null : RunId.make(item));
  const quiet = new Set(["q1", "q2", "q3", "q4"].map((id) => RunId.make(id)));

  it("folds back-to-back quiet runs together and lets a run with news split them", () => {
    const timeline = items("q1", "q1", "q2", "q2", "q2", "news", "news", "q3", "q3", "q4");
    expect(quietRunStreaks(timeline, runIdOf, quiet)).toEqual([
      { key: RunId.make("quiet:q1"), start: 0, end: 5, lastRunStart: 2, runCount: 2 },
      { key: RunId.make("quiet:q3"), start: 7, end: 10, lastRunStart: 9, runCount: 2 },
    ]);
  });

  it("leaves a running or unmarked run, and rows of no run, between the folds", () => {
    expect(quietRunStreaks(items("q1", "running", "q2", null, "q3"), runIdOf, quiet)).toEqual([
      { key: RunId.make("quiet:q1"), start: 0, end: 1, lastRunStart: 0, runCount: 1 },
      { key: RunId.make("quiet:q2"), start: 2, end: 3, lastRunStart: 2, runCount: 1 },
      { key: RunId.make("quiet:q3"), start: 4, end: 5, lastRunStart: 4, runCount: 1 },
    ]);
  });

  it("keeps a streak's key as later quiet runs join it, so an open fold stays open", () => {
    const before = quietRunStreaks(items("news", "q1", "q2"), runIdOf, quiet);
    const after = quietRunStreaks(items("news", "q1", "q2", "q3"), runIdOf, quiet);
    expect(after[0]?.key).toBe(before[0]?.key);
    expect(after[0]?.runCount).toBe(3);
  });
});

describe("quietRunsScheduledTaskId", () => {
  const scheduled = { role: "user", text: "Check Gmail.", scheduledTaskId: TASK_ID } as const;

  it("names the task only when it started every run in the streak", () => {
    expect(quietRunsScheduledTaskId([scheduled, scheduled], 2)).toBe(TASK_ID);
    // A background wake started the third run, so it has no prompt.
    expect(quietRunsScheduledTaskId([scheduled, scheduled], 3)).toBeUndefined();
    expect(
      quietRunsScheduledTaskId(
        [scheduled, { ...scheduled, scheduledTaskId: ScheduledTaskId.make("pr-watch") }],
        2,
      ),
    ).toBeUndefined();
  });
});

describe("quietRunsFoldLabel", () => {
  it("counts the checks and names the last one's time", () => {
    expect(quietRunsFoldLabel(1, "12:02 AM")).toBe("1 check, nothing new · 12:02 AM");
    expect(quietRunsFoldLabel(12, "12:02 AM")).toBe("12 checks, nothing new · last 12:02 AM");
  });
});
