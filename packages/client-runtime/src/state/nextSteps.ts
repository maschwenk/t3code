import type { NextStepOffer } from "@t3tools/contracts/nextSteps";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";

import type { EnvironmentThreadShell } from "./shell.ts";
import { announcedRun } from "./threadActivityAnnouncement.ts";
import { resolveSnoozePreset } from "./threadSettled.ts";

const ENDED_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

const FALLBACK_TOMORROW: SnoozePresetSetting = { kind: "at", day: "tomorrow", time: "09:00" };

/**
 * The thread's last run that actually ran, when it has ended and pills may follow it. A message
 * promoted to Steer leaves its queued run cancelled before it started, still the latest run, so
 * this skips to the last run that ran. Detail can lag the shell, so it skips only once the runs
 * include that cancelled run.
 */
export function endedRunForNextSteps(
  latestRun: EnvironmentThreadShell["latestRun"] | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): { readonly runId: OrchestrationV2Run["id"] } | null {
  const run = announcedRun(latestRun ?? null, runs);
  const skippedUnseenRun =
    latestRun != null &&
    run?.runId !== latestRun.runId &&
    !runs.some(
      (candidate) =>
        candidate.id === latestRun.runId &&
        candidate.status === "cancelled" &&
        candidate.startedAt === null,
    );
  return run !== null && !skippedUnseenRun && ENDED_STATUSES.has(run.status)
    ? { runId: run.runId }
    : null;
}

/** The offer while the run that produced it is still the thread's last ended run. */
export function offeredNextSteps(
  offer: NextStepOffer | undefined,
  latestRun: EnvironmentThreadShell["latestRun"] | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): NonNullable<NextStepOffer> | null {
  const ended = endedRunForNextSteps(latestRun, runs);
  return offer != null && ended?.runId === offer.runId ? offer : null;
}

/** When "Snooze until tomorrow" wakes the thread: the user's own tomorrow preset, else 9 AM. */
export function nextStepSnoozeUntil(
  presets: ReadonlyArray<SnoozePresetSetting>,
  now: Date,
): string {
  const tomorrow =
    presets.find((preset) => preset.kind === "at" && preset.day === "tomorrow") ??
    FALLBACK_TOMORROW;
  return (resolveSnoozePreset(tomorrow, now) ?? resolveSnoozePreset(FALLBACK_TOMORROW, now))!
    .snoozedUntil;
}
