import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  changeDraftProject,
  matchesScheduledTaskScope,
  rebaseTaskDraft,
  scheduleFromDraft,
  endFromDraft,
  scheduledTaskLine,
  taskToDraft,
} from "./scheduledTasksSettings.logic";

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "T3 Code",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

const sameIdElsewhere = member("first", serverId);
const groups = [group("t3code", [first, second, third]), group("other", [other, sameIdElsewhere])];
const tasks = [first, second, third, other, sameIdElsewhere].map((project, index) => ({
  id: `task-${index}`,
  environmentId: project.environmentId,
  projectId: project.id,
}));

describe("scheduled task settings scope", () => {
  it.each<{ search: SettingsScopeSearch; expected: string[] }>([
    { search: {}, expected: ["task-0", "task-1", "task-2", "task-3", "task-4"] },
    { search: { machine: laptopId }, expected: ["task-0", "task-1"] },
    { search: { project: "t3code" }, expected: ["task-0", "task-1", "task-2"] },
    { search: { project: "missing" }, expected: [] },
  ])("lists only matching tasks for $search", ({ search, expected }) => {
    const scope = resolveSettingsScope(search, groups, environments);
    expect(
      tasks
        .filter((task) => matchesScheduledTaskScope(scope, task.environmentId, task.projectId))
        .map((task) => task.id),
    ).toEqual(expected);
  });
});

const legacyTask: ScheduledTask = {
  id: ScheduledTaskId.make("legacy-task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  sendMode: "queue",
  workspaceStrategy: { type: "worktree", baseRef: "release" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

describe("fixed-time scheduled tasks", () => {
  it("restores the saved thread and checkout when the project changes back", () => {
    const task: ScheduledTask = {
      ...legacyTask,
      threadId: ThreadId.make("thread:bound"),
      threadMode: "continue",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/repos/checkout" },
    };
    const moved = changeDraftProject(taskToDraft(task), "project:other", task);
    expect(moved.threadId).toBe("");
    const restored = changeDraftProject(moved, task.projectId, task);
    expect(restored.threadId).toBe("thread:bound");
    expect(restored.existingWorktreePath).toBe("/repos/checkout");
    expect(
      changeDraftProject({ ...moved, threadMode: "new_thread" }, task.projectId, task),
    ).toMatchObject({ threadId: "", existingWorktreePath: "/repos/checkout" });
  });

  it("keeps a fixed run time and rejects a cleared one", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "14:30" },
    });
    expect(scheduleFromDraft(draft)).toEqual({ type: "fixed_time", timeOfDay: "14:30" });
    // A native time input reports "" when it is cleared or only partly filled.
    expect(scheduleFromDraft({ ...draft, timeOfDay: "" })).toBeNull();
  });
});

it("merges days changed elsewhere into an open form unless its days were edited", () => {
  const at = (weekdays: number[]): ScheduledTask => ({
    ...legacyTask,
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays },
  });
  const opened = taskToDraft(at([1, 2]));
  const days = (draft: typeof opened) =>
    rebaseTaskDraft({ base: opened, draft }, at([5])).draft.weekdays;
  expect(days({ ...opened, title: "Renamed" })).toEqual(new Set([5]));
  expect(days({ ...opened, weekdays: new Set([1, 3]) })).toEqual(new Set([1, 3]));
});

it("merges end conditions changed elsewhere into an open form unless they were edited", () => {
  const opened = taskToDraft({ ...legacyTask, maxRuns: 5 });
  const ended = { ...legacyTask, maxRuns: 9, endsAt: "2026-12-01T12:00:00.000Z" };
  const merge = (draft: typeof opened) => rebaseTaskDraft({ base: opened, draft }, ended).draft;
  expect(merge({ ...opened, title: "Renamed" })).toMatchObject({
    maxRuns: taskToDraft(ended).maxRuns,
    endMode: "at",
    endAt: taskToDraft(ended).endAt,
  });
  expect(merge({ ...opened, maxRuns: "3" })).toMatchObject({ maxRuns: "3", endMode: "at" });
  expect(merge({ ...opened, endMode: "duration", endAfterHours: "2" })).toMatchObject({
    maxRuns: taskToDraft(ended).maxRuns,
    endMode: "duration",
    endAfterHours: "2",
  });
});

describe("one-time scheduled tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("round-trips the run time through the local date-time input", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const runAt = "2026-11-03T17:00:42.000Z";
    const draft = taskToDraft({ ...legacyTask, schedule: { type: "once", runAt } });
    expect(draft.scheduleMode).toBe("once");
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt });
    vi.stubEnv("TZ", "America/New_York");
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).toEqual({ type: "once", runAt });
    const moved = scheduleFromDraft({ ...draft, runAt: "2026-11-04T09:30" });
    expect(moved).toEqual({ type: "once", runAt: new Date("2026-11-04T09:30").toISOString() });
    expect(scheduleFromDraft({ ...draft, runAt: "" })).toBeNull();
  });

  it("rejects a time skipped by daylight saving", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2027-03-14T18:00:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2027-03-14T02:30" })).toBeNull();
  });

  it("keeps the saved offset when an edit stays in an hour that repeats", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    // 01:30 PST, the second 01:30 on 2026-11-01.
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2026-11-01T09:30:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2026-11-01T01:35" })).toEqual({
      type: "once",
      runAt: "2026-11-01T09:35:00.000Z",
    });
  });
});

describe("webhook scheduled tasks", () => {
  const signature = { header: "x-signature", encoding: "base64", prefix: "" } as const;
  const webhookTask: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "webhook", signature },
    webhook: { path: "/api/hooks/legacy-task/token", url: null, hasSecret: true },
  };

  it("keeps a stored secret when the secret field is left blank", () => {
    const draft = taskToDraft(webhookTask);
    expect(draft.scheduleMode).toBe("webhook");
    expect(draft.signatureSecret).toBe("");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, signatureSecret: " new " })).toEqual({
      type: "webhook",
      signature: { ...signature, secret: "new" },
      maxDeliveryAgeMinutes: null,
    });
  });

  it("omits untouched dedupe settings when renaming a webhook", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 120,
    };
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, dedupe },
    });
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).toStrictEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds: "240" })).toMatchObject({
      dedupe: { ...dedupe, coalesceWindowSeconds: 240 },
    });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toStrictEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null, dedupe: {} });
  });

  it("sends filters only when the form changed them", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.action", op: "in", value: ["opened", "reopened"] },
    ] as const;
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, filters },
    });
    expect(draft.filters.map((filter) => filter.op)).toEqual(["equals", "in"]);
    // A title-only save leaves the key out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(0, 1) })).toMatchObject({
      filters: filters.slice(0, 1),
    });
    // Removing every row is a change, so it clears the stored filters.
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [{ id: "f1", path: "body.action", op: "in", value: " , " }],
      }),
    ).toBeNull();
  });

  it("keeps untouched legacy filter paths when editing other fields, but rejects submitting them", () => {
    const draft = taskToDraft({
      ...webhookTask,
      schedule: {
        type: "webhook",
        signature,
        filters: [{ path: "body.action.", op: "exists" }],
      },
    });
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, title: "Renamed" }, undefined, true)).toBeNull();
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [...draft.filters, { id: "f2", path: "body.repo", op: "exists", value: "" }],
      }),
    ).toBeNull();
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
  });
});

describe("scheduled task end conditions", () => {
  const now = Date.parse("2026-10-06T12:00:00.000Z");
  const intervalTask: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "interval", everyMs: 15 * 60_000 },
    endsAt: "2026-10-06T23:59:59.250Z",
    maxRuns: 40,
  };

  it("saves an untouched end exactly so an edit does not restart the schedule", () => {
    expect(endFromDraft(taskToDraft(intervalTask), now)).toEqual({
      endsAt: "2026-10-06T23:59:59.250Z",
      maxRuns: 40,
    });
  });

  it("resolves a duration from the time of saving", () => {
    const draft = {
      ...taskToDraft(intervalTask),
      endMode: "duration" as const,
      endAfterHours: "12",
    };
    expect(endFromDraft(draft, now)).toEqual({ endsAt: "2026-10-07T00:00:00.000Z", maxRuns: 40 });
  });

  it("rejects an end in the past and a fractional run limit", () => {
    const draft = taskToDraft(intervalTask);
    expect(endFromDraft({ ...draft, endAt: "2020-01-01T09:00" }, now)).toEqual({
      error: "Choose an end time in the future.",
    });
    expect(endFromDraft({ ...draft, maxRuns: "2.5" }, now)).toEqual({
      error: "Enter a whole number of runs, or leave it blank.",
    });
  });
});

// The host locale's clock for a wall time, so these pass in any locale (digits, day period, zero padding).
function clock(hour12: boolean, hour: number, minute: number) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12,
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, hour, minute));
}

it("follows the schedule label with its state, end conditions, and policy block", () => {
  const now = Date.parse("2026-10-06T12:00:00.000Z");
  const line = (task: Partial<ScheduledTask>, timeZone?: string) =>
    scheduledTaskLine({ ...legacyTask, ...task }, "24-hour", timeZone, now);
  const daily = { type: "fixed_time", timeOfDay: "16:31" } as const;
  const at = clock(false, 16, 31);
  expect(line({ schedule: daily }, "Etc/UTC")).toBe(`Daily at ${at} UTC`);
  expect(line({ schedule: daily })).toBe(`Daily at ${at}`);
  // The zone follows the time, ahead of the end conditions and a policy block.
  const nextRunAt = "2026-10-06T16:31:00.000Z";
  expect(line({ schedule: daily, nextRunAt, maxRuns: 3, runCount: 1 }, "Etc/UTC")).toBe(
    `Daily at ${at} UTC · 2 runs left`,
  );
  expect(line({ schedule: daily, blockedByPolicy: "Blocked by policy" }, "Etc/UTC")).toBe(
    `Daily at ${at} UTC · Blocked by policy`,
  );
  expect(line({ enabled: false })).toBe("Every 1 min · Paused");
  expect(line({ nextRunAt: null, maxRuns: 3, runCount: 3 })).toBe(
    "Every 1 min · Ended after 3 runs",
  );
  expect(line({ schedule: { type: "webhook", signature: null } }, "Etc/UTC")).toBe(
    "On webhook · Listening",
  );
});
