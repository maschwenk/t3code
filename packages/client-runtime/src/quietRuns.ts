import {
  RunId,
  type OrchestrationV2QuietRun,
  type OrchestrationV2Run,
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
  /** Still working, or a subagent card, whose later result can be news. */
  readonly live?: boolean;
}

/**
 * The quiet runs that may fold. A run stays in view while anything in it is live or holds a
 * subagent card, and when a person wrote any of its messages, since a steer into a run its agent
 * already marked quiet is news. Only a run started by one automated prompt folds.
 */
export function foldableQuietRunIds<Item>(
  items: ReadonlyArray<Item>,
  describe: (item: Item) => QuietRunItem,
  quietRunIds: ReadonlySet<RunId>,
): ReadonlySet<RunId> {
  if (quietRunIds.size === 0) return quietRunIds;
  const prompted = new Set<RunId>();
  const blocked = new Set<RunId>();
  for (const item of items) {
    const { runId, prompt, live } = describe(item);
    if (runId === null || !quietRunIds.has(runId) || blocked.has(runId)) continue;
    if (prompt !== undefined) {
      const { attribution } = resolveUserMessagePresentation(prompt);
      if (prompted.has(runId) || attribution === null || attribution === "guest") {
        blocked.add(runId);
      }
      prompted.add(runId);
    }
    if (live === true) blocked.add(runId);
  }
  return blocked.size === 0
    ? quietRunIds
    : new Set([...quietRunIds].filter((runId) => !blocked.has(runId)));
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
