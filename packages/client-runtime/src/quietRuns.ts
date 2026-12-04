import {
  RunId,
  type OrchestrationV2QuietRun,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { resolveUserMessagePresentation } from "./userMessage.ts";

type QuietRunCandidate = Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "quiet">;

/**
 * Completed runs that found nothing new. A run still working never counts, so its own agent can
 * mark it quiet mid-turn and it folds once it ends. Runs recorded before runs kept their own mark
 * count from the thread's record: every run after `shownRun` up to the recorded one was quiet.
 */
export function completedQuietRunIds(
  runs: ReadonlyArray<QuietRunCandidate>,
  quietRun: OrchestrationV2QuietRun | null | undefined,
): ReadonlySet<RunId> {
  const streakEnd = quietRun ? runs.find((run) => run.id === quietRun.runId)?.ordinal : undefined;
  const shownRunId = quietRun?.shownRun?.runId;
  // An unloaded shown run leaves the streak's start unknown, so only the recorded run counts.
  const streakStart =
    streakEnd === undefined
      ? undefined
      : shownRunId === undefined
        ? 0
        : (runs.find((run) => run.id === shownRunId)?.ordinal ?? streakEnd - 1);
  const ids = new Set<RunId>();
  for (const run of runs) {
    if (run.status !== "completed") continue;
    if (
      run.quiet === true ||
      (streakStart !== undefined &&
        streakEnd !== undefined &&
        run.ordinal > streakStart &&
        run.ordinal <= streakEnd)
    ) {
      ids.add(run.id);
    }
  }
  return ids;
}

type PromptMessage = Parameters<typeof resolveUserMessagePresentation>[0];

/** What folding needs to know about one timeline item. */
export interface QuietRunItem {
  readonly runId: RunId | null;
  /** A message sent into the run: its starting prompt, or a steer or follow-up. */
  readonly prompt?: PromptMessage;
  /** A background notification that woke the run, such as a monitor or command watch. */
  readonly notification?: Pick<OrchestrationV2Notification, "source">;
  /** Neither: a finished reply, or work that `quietFoldableTurnItem` accepts. */
  readonly foldable?: boolean;
}

const QUIET_WORK_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "reasoning",
]);
const FINISHED_ITEM_STATUSES: ReadonlySet<OrchestrationV2TurnItem["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * Whether a turn item may sit inside a folded run: finished tool work or thinking. The phone
 * never shows a todo list, so it counts as foldable on both clients alike.
 */
export function quietFoldableTurnItem(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return (
    item.type === "todo_list" ||
    (QUIET_WORK_ITEM_TYPES.has(item.type) && FINISHED_ITEM_STATUSES.has(item.status))
  );
}

/**
 * The quiet runs that may fold: a loaded automated prompt or background notification starts the
 * run and every later item is a finished reply or foldable work. Anything else, such as a steer,
 * an approval, question, subagent or plan card, an error, or live work, keeps the run in view.
 * `describe` returns several items for a row that groups them.
 */
export function foldableQuietRunIds<Item>(
  items: ReadonlyArray<Item>,
  describe: (item: Item) => QuietRunItem | ReadonlyArray<QuietRunItem>,
  quietRunIds: ReadonlySet<RunId>,
): ReadonlySet<RunId> {
  if (quietRunIds.size === 0) return quietRunIds;
  const seen = new Set<RunId>();
  const blocked = new Set<RunId>();
  const visit = ({ runId, prompt, notification, foldable }: QuietRunItem) => {
    if (runId === null || !quietRunIds.has(runId) || blocked.has(runId)) return;
    const first = !seen.has(runId);
    seen.add(runId);
    const starts =
      prompt !== undefined
        ? !personWrote(prompt)
        : notification === undefined
          ? undefined
          : !handsBackSubagentWork(notification);
    if (starts === undefined ? first || foldable !== true : !first || !starts) {
      blocked.add(runId);
    }
  };
  for (const item of items) {
    const described = describe(item);
    if ("runId" in described) visit(described);
    else for (const part of described) visit(part);
  }
  return blocked.size === 0
    ? quietRunIds
    : new Set([...quietRunIds].filter((runId) => !blocked.has(runId)));
}

/** A helper agent handing back its work: the user often needs to read that result. */
function handsBackSubagentWork({ source }: Pick<OrchestrationV2Notification, "source">): boolean {
  return source.kind === "delegated_task" || source.kind === "subagent";
}

function personWrote(prompt: PromptMessage): boolean {
  const { attribution } = resolveUserMessagePresentation(prompt);
  return attribution === null || attribution === "guest";
}

export interface QuietRunStreak {
  /** Keyed by its first run, so the fold stays open while later quiet runs join it. */
  readonly key: RunId;
  /** Index of the streak's first item. */
  readonly start: number;
  /** Index after the streak's last item. */
  readonly end: number;
  /** Index of the last run's first item. */
  readonly lastRunStart: number;
  readonly runCount: number;
}

/**
 * Back-to-back items of foldable quiet runs, each streak in order. Any item of another run, or of
 * no run, ends a streak, so a run with news always shows between the folds.
 */
export function quietRunStreaks<Item>(
  items: ReadonlyArray<Item>,
  runIdOf: (item: Item) => RunId | null,
  quietRunIds: ReadonlySet<RunId>,
): Array<QuietRunStreak> {
  const streaks: Array<QuietRunStreak> = [];
  if (quietRunIds.size === 0) return streaks;
  let open: { key: RunId; start: number; lastRunStart: number; runs: Set<RunId> } | null = null;
  const close = (end: number) => {
    if (open === null) return;
    const { key, start, lastRunStart, runs } = open;
    streaks.push({ key: quietRunFoldKey(key), start, end, lastRunStart, runCount: runs.size });
    open = null;
  };
  for (const [index, item] of items.entries()) {
    const runId = runIdOf(item);
    if (runId === null || !quietRunIds.has(runId)) {
      close(index);
      continue;
    }
    if (open === null) {
      open = { key: runId, start: index, lastRunStart: index, runs: new Set([runId]) };
    } else if (!open.runs.has(runId)) {
      open.runs.add(runId);
      open.lastRunStart = index;
    }
  }
  close(items.length);
  return streaks;
}

/** The scheduled task that sent every folded prompt, or undefined when any came from elsewhere. */
export function quietRunsScheduledTaskId(
  prompts: Iterable<Parameters<typeof resolveUserMessagePresentation>[0]>,
): ScheduledTaskId | undefined {
  let taskId: ScheduledTaskId | undefined;
  for (const prompt of prompts) {
    const { scheduledTaskId } = resolveUserMessagePresentation(prompt);
    if (scheduledTaskId === undefined || (taskId !== undefined && taskId !== scheduledTaskId)) {
      return undefined;
    }
    taskId = scheduledTaskId;
  }
  return taskId;
}

function quietRunFoldKey(firstRunId: RunId): RunId {
  return RunId.make(`quiet:${firstRunId}`);
}

/** "12 checks, nothing new · last 12:02 AM"; `time` is the last check's, already formatted. */
export function quietRunsFoldLabel(count: number, time: string, resolve: M = mFallback): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} check, nothing new · ${{ time }}`,
        other: part`${{ count }} checks, nothing new · last ${{ time }}`,
      },
    )}`,
  );
}
