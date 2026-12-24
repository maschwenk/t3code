import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

/** The moment CEO mode tests treat as now: a weekday afternoon. */
const NOW = DateTime.makeUnsafe("2026-12-10T15:00:00.000Z");
export const NOW_MS = DateTime.toEpochMillis(NOW);

export const minutesAgo = (minutes: number) => DateTime.makeUnsafe(NOW_MS - minutes * 60_000);

export const HOME_PROJECT = ProjectId.make("project:home");

/**
 * A top-level thread the user started, whose run `run:<id>` finished an hour ago and was never
 * looked at. Overrides set everything else.
 */
export function threadShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const threadId = ThreadId.make(id);
  const instanceId = ProviderInstanceId.make("claudeAgent");
  return {
    id: threadId,
    projectId: HOME_PROJECT,
    title: `Thread ${id}`,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "claude-sonnet-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    createdBy: "user",
    creationSource: "web",
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    latestRunId: RunId.make(`run:${id}`),
    latestRunStartedAt: minutesAgo(90),
    latestRunCompletedAt: minutesAgo(60),
    activeRunId: null,
    activityRunStatus: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: minutesAgo(90),
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 6,
    visibleItemCount: 6,
    createdAt: minutesAgo(600),
    updatedAt: minutesAgo(60),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

/** The thread with a new run going, as when the user or an agent sends it a message. */
export function runningShell(
  shell: OrchestrationV2ThreadShell,
  runId: string,
  startedMinutesAgo = 0,
): OrchestrationV2ThreadShell {
  return {
    ...shell,
    latestRunId: RunId.make(runId),
    activeRunId: RunId.make(runId),
    latestRunStartedAt: minutesAgo(startedMinutesAgo),
    activityRunStartedAt: minutesAgo(startedMinutesAgo),
    latestRunCompletedAt: null,
    activityRunStatus: "running",
    status: "running",
  };
}
