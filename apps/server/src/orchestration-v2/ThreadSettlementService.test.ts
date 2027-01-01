import { assert, describe, expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ContractServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type { SettlementReplyCheckInput } from "@t3tools/provider-core/server/textGeneration";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as GitManager from "../git/GitManager.ts";
import * as SettlementDecisions from "../persistence/SettlementDecisions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as CompletionNotificationTriage from "./CompletionNotificationTriage.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<
    ProjectionStore.ProjectionSettlementCandidate,
    "latestResumingMessageAt" | "automatedRunWindows"
  >;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const upper = {
      ...link,
      number: 43,
      url: "https://example.test/owner/repository/pull/43",
      snapshot: {
        ...link.snapshot!,
        baseBranch: "feature",
        headBranch: "follow-up",
        mergedAt: DateTime.formatIso(at(-500)),
      },
    };
    const optedOut = {
      ...thread,
      pullRequests: [link, upper],
      settleOnMerge: { "example.test/owner/repository#42": false },
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: optedOut }),
    ).toBeNull();

    const requested = { ...thread, settleOnMerge: { "example.test/owner/repository#42": true } };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: requested }),
    ).toEqual(thread.latestRunCompletedAt);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: requested,
        autoSettleOnMerge: false,
      }),
    ).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });

  it("settles on a merge an automated run made, but not on a pull request it closed", () => {
    const minutes = (count: number) => at(count * 60 * 1_000);
    const link = (number: number, state: "merged" | "closed", finishedAt: DateTime.Utc) => ({
      host: "example.test",
      repository: "owner/repository",
      number,
      url: `https://example.test/owner/repository/pull/${number}`,
      source: "created" as const,
      linkedAt: DateTime.formatIso(minutes(-240)),
      snapshot: {
        state,
        title: "Pull request",
        headBranch: `feature-${number}`,
        baseBranch: "main",
        isDraft: false,
        updatedAt: DateTime.formatIso(finishedAt),
        syncedAt: DateTime.formatIso(finishedAt),
        ...(state === "merged"
          ? { mergedAt: DateTime.formatIso(finishedAt) }
          : { closedAt: DateTime.formatIso(finishedAt) }),
      },
      stack: null,
    });
    const settle = (pullRequests: ReadonlyArray<ReturnType<typeof link>>) =>
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({
          latestUserMessageAt: minutes(-120),
          latestRunStartedAt: minutes(-60),
          latestRunCompletedAt: minutes(-50),
          automatedRunWindows: [{ startedAt: minutes(-60), completedAt: minutes(-50) }],
          pullRequests,
        }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: true,
      });

    // A background wake merges its work and then closes a diagnostic pull request: the merge decides.
    const diagnostic = link(2, "closed", minutes(-55));
    expect(settle([link(1, "merged", minutes(-58)), diagnostic])).toEqual(minutes(-50));
    expect(settle([link(1, "merged", minutes(-150)), diagnostic])).toBeNull();

    // The sweep's lookup of the thread's own reference returns the same closed pull request.
    const reference = {
      projectId: ProjectId.make("project-1"),
      repository: "owner/repository",
      number: 2,
      url: diagnostic.url,
    };
    for (const lookedUp of [{ linkedPullRequest: reference }, { branchPullRequest: reference }]) {
      expect(
        ThreadSettlementService.resolveAutoSettlementAt({
          thread: shell({
            latestUserMessageAt: minutes(-120),
            latestRunStartedAt: minutes(-60),
            latestRunCompletedAt: minutes(-50),
            automatedRunWindows: [{ startedAt: minutes(-60), completedAt: minutes(-50) }],
            pullRequests: [diagnostic],
            ...lookedUp,
          }),
          pullRequest: { state: "closed", closedAt: DateTime.formatIso(minutes(-55)) },
          nowMs: NOW_MS,
          autoSettleAfterDays: null,
          autoSettleOnMerge: true,
        }),
      ).toBeNull();
    }
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

type SettlementService = Effect.Success<typeof ThreadSettlementService.make>;
type AutoSettleCommand = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

function makeProject(
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

function makeThread(id: string, overrides: Partial<SettlementShell> = {}): SettlementShell {
  return shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });
}

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

function makeSnapshot(
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects,
    threads,
    archivedThreads: [],
  };
}

function finishedLink(
  state: "closed" | "merged",
  linkedAt: string,
  finishedAt: string,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "created",
    linkedAt,
    snapshot: {
      state,
      title: "Pull request",
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: finishedAt,
      syncedAt: finishedAt,
      ...(state === "merged" ? { mergedAt: finishedAt } : { closedAt: finishedAt }),
    },
    stack: null,
  };
}

function makeBranchPullRequest(state: "open" | "closed" | "merged", number = 42) {
  return {
    number,
    title: "Pull request",
    url: `https://example.test/owner/repository/pull/${number}`,
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: NOW,
    closedAt: state === "closed" ? NOW : null,
    mergedAt: state === "merged" ? NOW : null,
  } satisfies GitManager.GitBranchPullRequest;
}

function appThread(threadId: ThreadId): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

/** The records the reply gate reads for a thread's latest run; no `run`, no run at all. */
function latestRunRecords(input: {
  readonly threadId: ThreadId;
  readonly run?: {
    readonly id: RunId;
    readonly status?: OrchestrationV2Run["status"];
    readonly request?: { readonly text: string; readonly by: "user" | "agent" | "scheduled" };
    readonly reply?: string;
    readonly stopped?: boolean;
  };
}): OrchestrationV2ThreadProjection {
  const at = DateTime.makeUnsafe(NOW);
  const projection = ProjectionStore.emptyProjection({
    type: "thread.created",
    id: EventId.make(`event:created:${input.threadId}`),
    threadId: input.threadId,
    occurredAt: at,
    payload: appThread(input.threadId),
  });
  const { run } = input;
  if (run === undefined) return projection;
  const userMessageId = MessageId.make(`message:request:${run.id}`);
  const message = (
    id: MessageId,
    role: "user" | "assistant",
    text: string,
    by: "user" | "agent" | "scheduled",
  ): OrchestrationV2ConversationMessage => ({
    createdBy: by === "agent" ? "agent" : "user",
    creationSource: by === "agent" ? "provider" : "web",
    ...(by === "scheduled" ? { scheduledTaskId: ScheduledTaskId.make("task:monitor") } : {}),
    id,
    threadId: input.threadId,
    runId: run.id,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  });
  return {
    ...projection,
    runs: [
      {
        id: run.id,
        threadId: input.threadId,
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        providerThreadId: null,
        userMessageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: run.status ?? "completed",
        requestedAt: at,
        startedAt: at,
        completedAt: at,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      ...(run.request === undefined
        ? []
        : [message(userMessageId, "user", run.request.text, run.request.by)]),
      ...(run.reply === undefined
        ? []
        : [message(MessageId.make(`message:reply:${run.id}`), "assistant", run.reply, "agent")]),
    ],
    turnItems: run.stopped
      ? [
          {
            id: TurnItemId.make(`turn-item:stop:${run.id}`),
            threadId: input.threadId,
            runId: run.id,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Interrupt requested",
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "run_interrupt_request",
            message: "Stopped by the user",
          },
        ]
      : [],
  };
}

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly settings: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly events?: Stream.Stream<OrchestrationV2DomainEvent>;
  /** What the reply gate reads about each thread's latest run; see `latestRunRecords`. */
  readonly runRecords?: ReadonlyArray<OrchestrationV2ThreadProjection>;
  readonly checkSettlementReply?: TextGeneration.TextGeneration["Service"]["checkSettlementReply"];
  /** Whether notification triage calls a run news; unset, any triage read fails the test. */
  readonly shouldNotify?: CompletionNotificationTriage.CompletionNotificationTriage["Service"]["shouldNotify"];
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReads = yield* Queue.unbounded<void>();
  const settings = yield* Ref.make(options.settings);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const runRecords = yield* Ref.make(options.runRecords ?? []);
  const replyChecks = yield* Ref.make<ReadonlyArray<SettlementReplyCheckInput>>([]);
  const triagedRuns = yield* Ref.make<ReadonlyArray<RunId>>([]);

  const updateSettings = (patch: ServerSettingsPatch) =>
    Effect.gen(function* () {
      const next = applyServerSettingsPatch(yield* Ref.get(settings), patch);
      yield* Ref.set(settings, next);
      yield* PubSub.publish(settingsChanges, next);
      return next;
    });

  const layerDependencies = Layer.mergeAll(
    PendingSettleScripts.layer,
    SettlementDecisions.layer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Ref.get(snapshots).pipe(Effect.map((snapshot) => snapshot.projects)),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: () =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads.map((thread) => ({
              ...thread,
              pullRequests: thread.pullRequests ?? [],
            })),
          ),
        ),
      getSettlementCandidates: (threadId) =>
        Queue.offer(snapshotReads, undefined).pipe(
          Effect.andThen(Ref.get(snapshots)),
          Effect.map((snapshot) =>
            threadId === undefined
              ? snapshot.threads
              : snapshot.threads.filter((thread) => thread.id === threadId),
          ),
        ),
      getThreadRecords: (threadId) =>
        Ref.get(runRecords).pipe(
          Effect.map(
            (records) =>
              records.find((record) => record.thread.id === threadId) ??
              latestRunRecords({ threadId }),
          ),
        ),
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      checkSettlementReply: (input) =>
        Ref.update(replyChecks, (checks) => [...checks, input]).pipe(
          Effect.andThen(
            options.checkSettlementReply?.(input) ??
              Effect.die(new Error("Unexpected settlement reply check")),
          ),
        ),
    }),
    Layer.mock(CompletionNotificationTriage.CompletionNotificationTriage)({
      judge: (input) =>
        Ref.update(triagedRuns, (runs) => [...runs, input.runId]).pipe(
          Effect.andThen(
            options.shouldNotify?.(input) ?? Effect.die(new Error("Unexpected completion triage")),
          ),
          Effect.map((notify) => ({ notify, quiet: !notify })),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamReactorEvents: () => options.events ?? Stream.never,
      dispatch: (command) =>
        command.type === "thread.auto-settle"
          ? Ref.update(commands, (recorded) => [...recorded, command]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            )
          : Effect.die(new Error(`Unexpected command: ${command.type}`)),
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      hasActiveSubprocess: () => Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest: (input, lookupOptions) =>
        options.branchPullRequest?.(input, lookupOptions) ?? Effect.succeed(null),
      invalidateStatus: () => Effect.void,
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      subscribeMerges: Effect.succeed(Stream.never),
      subscribeRefreshes: Stream.never,
      pollsChecks: () => false,
    }),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: () => Effect.succeed(null),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Ref.get(settings),
      subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
    }),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(1)),
    ),
    FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
    Path.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

  return {
    activation,
    snapshots,
    snapshotReads,
    commands,
    runRecords,
    replyChecks,
    triagedRuns,
    updateSettings,
    layer: layerDependencies,
  };
});

/** The settlement decision log, oldest first. */
const recordedDecisions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly thread_id: string;
    readonly outcome: string;
    readonly rule: string;
    readonly hold_reason: string | null;
    readonly run_id: string | null;
    readonly reply_check_json: string | null;
    readonly inputs_json: string;
    readonly server_version: string;
  }>`
    SELECT thread_id, outcome, rule, hold_reason, run_id, reply_check_json, inputs_json,
      server_version
    FROM settlement_decisions ORDER BY id
  `;
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: SettlementService,
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<void>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect("tells the orchestrator which rule settled each thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        // The thread's own agent closed a pull request it opened after the user's last message,
        // too recently for inactivity to settle it.
        const closed = makeThread("closed-pull-request", {
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-28T10:00:00.000Z"),
          latestRunCompletedAt: DateTime.makeUnsafe("2026-08-28T11:00:00.000Z"),
          pullRequests: [
            finishedLink("closed", "2026-08-28T10:30:00.000Z", "2026-08-28T10:55:00.000Z"),
          ],
        });
        const merged = makeThread("merged-pull-request", {
          pullRequests: [finishedLink("merged", "2026-08-20T00:00:00.000Z", NOW)],
        });
        // Nothing linked: the sweep finds the merged pull request from the thread's branch.
        const onBranch = makeThread("branch-pull-request", {
          branch: "feature",
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-28T10:00:00.000Z"),
        });
        const idle = makeThread("idle");
        // Its pull request merged, but the agent still waits on a watch, which holds it.
        const watched = makeThread("watched-pull-request", {
          pullRequests: [finishedLink("merged", "2026-08-20T00:00:00.000Z", NOW)],
          pendingBackgroundTasks: [
            {
              taskId: "pull-request-watch:example.test/owner/repository#42",
              description: "Watching pull request #42",
              kind: "monitor",
              awaited: true,
            },
          ],
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([closed, merged, onBranch, idle, watched]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: 3,
            sidebarAutoSettleOnMerge: true,
          },
          // Not the #42 the other threads link: another thread's pull request never settles an
          // unlinked thread on its branch.
          branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged", 43)),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.make;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(
            new Map(commands.map((command) => [command.threadId, command.settlementSource])),
          ).toEqual(
            new Map([
              [closed.id, "auto_pull_request_closed"],
              [merged.id, "auto_pull_request_merged"],
              [onBranch.id, "auto_branch_pull_request_merged"],
              [idle.id, "auto_inactivity"],
            ]),
          );
          // Each settle is logged with its rule, and so is the rule the watch is holding back.
          const decisions = yield* recordedDecisions;
          expect(
            new Map(
              decisions.map((row) => [row.thread_id, [row.outcome, row.rule, row.hold_reason]]),
            ),
          ).toEqual(
            new Map([
              [closed.id, ["settled", "auto_pull_request_closed", null]],
              [merged.id, ["settled", "auto_pull_request_merged", null]],
              [onBranch.id, ["settled", "auto_branch_pull_request_merged", null]],
              [idle.id, ["settled", "auto_inactivity", null]],
              [watched.id, ["held", "auto_pull_request_merged", "background_work"]],
            ]),
          );
          const watchedRow = decisions.find((row) => row.thread_id === watched.id);
          expect(JSON.parse(watchedRow?.inputs_json ?? "null")?.thread.id).toBe(watched.id);
          expect(decisions.every((row) => row.server_version !== "")).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect("leaves a thread active when its scheduled check ends with no reply", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const finished = {
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe(NOW),
        } as const;
        const check = makeThread("quiet-check", {
          ...finished,
          latestRunId: RunId.make("run:quiet-check"),
          latestRunQuiet: true,
        });
        // Settles with every rule off, so it proves the completion below reached the sweep.
        const delegated = makeThread("delegated", {
          ...finished,
          latestRunId: RunId.make("run:delegated"),
          lineage: {
            parentThreadId: check.id,
            relationshipToParent: "subagent",
            rootThreadId: check.id,
          },
        });
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([check]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          },
          events: Stream.fromQueue(events),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.make;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* Ref.set(fixture.snapshots, makeSnapshot([check, delegated]));
          for (const thread of [check, delegated]) {
            const [run] = latestRunRecords({
              threadId: thread.id,
              run: { id: thread.latestRunId! },
            }).runs;
            yield* Queue.offer(events, {
              type: "run.updated",
              id: EventId.make(`event:completed:${thread.id}`),
              threadId: thread.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: run!,
            });
            yield* Queue.take(fixture.snapshotReads);
            yield* service.drain;
          }
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            delegated.id,
          ]);
        }).pipe(Effect.scoped, Effect.provide(fixture.layer));
      }),
    ),
  );
});

describe("ThreadSettlementServiceV2 reply check", () => {
  const RUN_ENDED_AT = DateTime.makeUnsafe("2026-08-28T10:00:00.000Z");
  // The user last wrote on 08-20 and the pull request merged at NOW, after the latest run ended.
  const mergedThread = (
    id: string,
    overrides: Partial<SettlementShell> & { readonly latestRunCompletedAt?: DateTime.Utc } = {},
  ) => {
    const completedAt = overrides.latestRunCompletedAt ?? RUN_ENDED_AT;
    return makeThread(id, {
      status: "completed",
      latestRunId: RunId.make(`run:${id}:1`),
      latestRunStartedAt: DateTime.subtract(completedAt, { minutes: 20 }),
      latestRunCompletedAt: completedAt,
      pullRequests: [finishedLink("merged", "2026-08-20T00:00:00.000Z", NOW)],
      ...overrides,
    });
  };
  const records = (
    thread: SettlementShell,
    reply: string,
    run: { readonly by?: "user" | "agent" | "scheduled"; readonly stopped?: boolean } = {},
  ) =>
    latestRunRecords({
      threadId: thread.id,
      run: {
        id: thread.latestRunId!,
        request: { text: `Request for ${thread.id}`, by: run.by ?? "user" },
        reply,
        ...(run.stopped ? { stopped: true } : {}),
      },
    });
  const settings = { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 };
  // The model's verdict: a reply that ends in a question needs the user.
  const asksWhenQuestion: TextGeneration.TextGeneration["Service"]["checkSettlementReply"] = (
    input,
  ) => Effect.succeed({ needsUser: input.reply.trimEnd().endsWith("?") });
  const sources = (commands: ReadonlyArray<AutoSettleCommand>) =>
    new Map(commands.map((command) => [command.threadId, command.settlementSource]));
  // Sweeps every candidate again now, without waiting for the minute timer.
  const sweepAgain = (
    fixture: Effect.Success<ReturnType<typeof makeHarness>>,
    service: SettlementService,
    patch: ServerSettingsPatch,
  ) =>
    Effect.gen(function* () {
      yield* service.drain;
      yield* Queue.clear(fixture.snapshotReads);
      yield* fixture.updateSettings(patch);
      yield* Queue.take(fixture.snapshotReads);
      yield* service.drain;
    });

  it.effect(
    "keeps a merged thread whose last reply needs the user and settles one that does not",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const asks = mergedThread("asks");
          const done = mergedThread("done");
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([asks, done]),
            settings,
            runRecords: [
              records(asks, "Merged. Want me to post the summary in the thread?"),
              records(done, "Merged, and the deploy finished.", { by: "scheduled" }),
            ],
            checkSettlementReply: asksWhenQuestion,
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.make;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            expect(sources(yield* Ref.get(fixture.commands))).toEqual(
              new Map([[done.id, "auto_pull_request_merged"]]),
            );
            const checks = yield* Ref.get(fixture.replyChecks);
            expect(checks.find((check) => check.request === `Request for ${asks.id}`)).toEqual({
              cwd: "/workspace/project",
              request: `Request for ${asks.id}`,
              requestOrigin: "user",
              reply: "Merged. Want me to post the summary in the thread?",
              pullRequestState: "merged",
              pullRequestFinishedAfterReply: true,
              modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
            });
            expect(
              checks.find((check) => check.request === `Request for ${done.id}`)?.requestOrigin,
            ).toBe("scheduled");
          }).pipe(Effect.scoped, Effect.provide(fixture.layer));
        }),
      ),
  );

  it.effect("asks the model once per run, and again for the next run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const asks = mergedThread("asks-once");
        // Found from the branch, not a link: the lookup path is held the same way.
        const onBranch = makeThread("branch-asks-once", {
          branch: "feature",
          status: "completed",
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-28T08:00:00.000Z"),
          latestRunId: RunId.make("run:branch-asks-once:1"),
          latestRunCompletedAt: RUN_ENDED_AT,
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([asks, onBranch]),
          settings,
          runRecords: [
            records(asks, "Want both, or just one?"),
            records(onBranch, "I'm holding until you say yes. Should I add his paths?"),
          ],
          checkSettlementReply: asksWhenQuestion,
          // Not the #42 the other thread links.
          branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged", 43)),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.make;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* sweepAgain(fixture, service, { sidebarAutoSettleAfterDays: 4 });
          yield* sweepAgain(fixture, service, { sidebarAutoSettleAfterDays: 5 });
          assert.deepEqual(yield* Ref.get(fixture.commands), []);
          assert.equal((yield* Ref.get(fixture.replyChecks)).length, 2);

          // A scheduled check-in runs again and reports nothing that needs the user.
          const nextRun = { ...asks, latestRunId: RunId.make("run:asks-once:2") };
          yield* Ref.set(fixture.snapshots, makeSnapshot([nextRun, onBranch]));
          yield* Ref.update(fixture.runRecords, (current) => [
            records(nextRun, "No change since the last check.", { by: "scheduled" }),
            ...current,
          ]);
          yield* sweepAgain(fixture, service, { sidebarAutoSettleAfterDays: 6 });
          expect(sources(yield* Ref.get(fixture.commands))).toEqual(
            new Map([[asks.id, "auto_pull_request_merged"]]),
          );
          assert.equal((yield* Ref.get(fixture.replyChecks)).length, 3);

          // Three sweeps held each first run once, with what the model said; then the next run settled.
          const decisions = (yield* recordedDecisions).map((row) => ({
            thread: row.thread_id,
            run: row.run_id,
            outcome: row.outcome,
            rule: row.rule,
            hold: row.hold_reason,
            check: JSON.parse(row.reply_check_json ?? "null"),
          }));
          const model = `${settings.textGenerationModelSelection.instanceId}:${settings.textGenerationModelSelection.model}`;
          expect(decisions).toEqual([
            {
              thread: asks.id,
              run: asks.latestRunId,
              outcome: "held",
              rule: "auto_pull_request_merged",
              hold: "needs_user",
              check: {
                outcome: "holds",
                reason: "needs_user",
                verdict: { model, requestOrigin: "user", needsUser: true, attempt: 1 },
              },
            },
            {
              thread: onBranch.id,
              run: onBranch.latestRunId,
              outcome: "held",
              rule: "auto_branch_pull_request_merged",
              hold: "needs_user",
              check: {
                outcome: "holds",
                reason: "needs_user",
                verdict: { model, requestOrigin: "user", needsUser: true, attempt: 1 },
              },
            },
            {
              thread: asks.id,
              run: nextRun.latestRunId,
              outcome: "settled",
              rule: "auto_pull_request_merged",
              hold: null,
              check: {
                outcome: "settles",
                verdict: { model, requestOrigin: "scheduled", needsUser: false, attempt: 1 },
              },
            },
          ]);
        }).pipe(Effect.scoped, Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect("holds while the model fails, retrying a bounded number of times", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = mergedThread("model-down");
        const calls = yield* Queue.unbounded<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          settings,
          runRecords: [records(thread, "Merged, nothing left to do.")],
          checkSettlementReply: () =>
            Queue.offer(calls, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new TextGenerationError({
                    operation: "checkSettlementReply",
                    detail: "Request rejected (429)",
                  }),
                ),
              ),
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.make;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* Queue.take(calls);
          // Sweeps inside the retry delay do not ask again.
          yield* sweepAgain(fixture, service, { sidebarAutoSettleAfterDays: 4 });
          yield* TestClock.adjust("4 minutes");
          yield* service.drain;
          assert.equal((yield* Ref.get(fixture.replyChecks)).length, 1);

          yield* TestClock.adjust("1 minute");
          yield* Queue.take(calls);
          yield* TestClock.adjust("30 minutes");
          yield* Queue.take(calls);
          // Three failures use up the retries; only inactivity can settle this run now.
          yield* TestClock.adjust("2 hours");
          yield* sweepAgain(fixture, service, { sidebarAutoSettleAfterDays: 5 });
          assert.equal((yield* Ref.get(fixture.replyChecks)).length, 3);
          assert.deepEqual(yield* Ref.get(fixture.commands), []);
        }).pipe(Effect.scoped, Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect.each([true, false])(
    "does not settle on a merge after the latest run failed, was interrupted, or was stopped (reply check %s)",
    (checkReply) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const idleSince = {
            latestRunCompletedAt: DateTime.makeUnsafe("2026-08-26T10:00:00.000Z"),
          };
          const failed = mergedThread("failed-run", { ...idleSince, status: "failed" });
          const interrupted = mergedThread("interrupted-run", {
            ...idleSince,
            status: "interrupted",
          });
          // Stop pressed after the run completed, while its background work still ran.
          const stopped = mergedThread("stopped-run", idleSince);
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([failed, interrupted, stopped]),
            settings: { ...settings, sidebarAutoSettleReplyCheck: checkReply },
            runRecords: [
              latestRunRecords({
                threadId: failed.id,
                run: { id: failed.latestRunId!, status: "failed", reply: "API Error: 429" },
              }),
              latestRunRecords({
                threadId: interrupted.id,
                run: { id: interrupted.latestRunId!, status: "interrupted", reply: "Stopped." },
              }),
              records(stopped, "All merged and verified.", { stopped: true }),
            ],
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.make;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            assert.deepEqual(yield* Ref.get(fixture.commands), []);

            // Inactivity still settles them.
            yield* sweepAgain(fixture, service, { sidebarAutoSettleAfterDays: 1 });
            expect(sources(yield* Ref.get(fixture.commands))).toEqual(
              new Map([
                [failed.id, "auto_inactivity"],
                [interrupted.id, "auto_inactivity"],
                [stopped.id, "auto_inactivity"],
              ]),
            );
            assert.deepEqual(yield* Ref.get(fixture.replyChecks), []);
          }).pipe(Effect.scoped, Effect.provide(fixture.layer));
        }),
      ),
  );

  it.effect("settles on merge without asking the model while the reply check is off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const asks = mergedThread("asks-check-off");
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([asks]),
          settings: { ...settings, sidebarAutoSettleReplyCheck: false },
          runRecords: [records(asks, "Want me to send it?")],
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.make;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(sources(yield* Ref.get(fixture.commands))).toEqual(
            new Map([[asks.id, "auto_pull_request_merged"]]),
          );
          assert.deepEqual(yield* Ref.get(fixture.replyChecks), []);
        }).pipe(Effect.scoped, Effect.provide(fixture.layer));
      }),
    ),
  );

  it.effect.each([true, false])(
    "keeps a scheduled report visible when its run reopened a long-merged thread (triage %s)",
    (notificationTriage) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          // Merged a week before the scheduled run that reopened each thread.
          const mergedLastWeek = {
            pullRequests: [
              finishedLink("merged", "2026-08-20T00:00:00.000Z", "2026-08-21T00:00:00.000Z"),
            ],
          };
          const digest = mergedThread("daily-digest", mergedLastWeek);
          const monitor = mergedThread("quiet-monitor", mergedLastWeek);
          // Merged once the run was under way: the run's own outcome, which settles as before.
          const mergedByRun = mergedThread("merged-by-run");
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([digest, monitor, mergedByRun]),
            settings: { ...settings, notificationTriage },
            runRecords: [
              records(digest, "Theo's new video compares three models; on X, two launches.", {
                by: "scheduled",
              }),
              records(monitor, "No change since yesterday.", { by: "scheduled" }),
              records(mergedByRun, "Merged it once CI passed.", { by: "scheduled" }),
            ],
            checkSettlementReply: asksWhenQuestion,
            shouldNotify: (input) => Effect.succeed(input.threadId === digest.id),
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.make;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            const settled = new Map([
              [monitor.id, "auto_pull_request_merged"],
              [mergedByRun.id, "auto_pull_request_merged"],
            ]);
            if (!notificationTriage) settled.set(digest.id, "auto_pull_request_merged");
            expect(sources(yield* Ref.get(fixture.commands))).toEqual(settled);
            expect((yield* Ref.get(fixture.triagedRuns)).toSorted()).toEqual(
              notificationTriage ? [digest.latestRunId, monitor.latestRunId].toSorted() : [],
            );
            if (!notificationTriage) return;
            // Triage alone held the digest: the reply check, which would have let it settle, never ran.
            expect(
              (yield* Ref.get(fixture.replyChecks)).map((check) => check.request).toSorted(),
            ).toEqual([`Request for ${monitor.id}`, `Request for ${mergedByRun.id}`].toSorted());
            const held = (yield* recordedDecisions).filter((row) => row.thread_id === digest.id);
            expect(
              held.map((row) => ({
                outcome: row.outcome,
                rule: row.rule,
                hold: row.hold_reason,
                check: JSON.parse(row.reply_check_json ?? "null"),
              })),
            ).toEqual([
              {
                outcome: "held",
                rule: "auto_pull_request_merged",
                hold: "scheduled_news",
                check: { outcome: "holds", reason: "scheduled_news" },
              },
            ]);
          }).pipe(Effect.scoped, Effect.provide(fixture.layer));
        }),
      ),
  );

  it.effect(
    "still settles a thread on inactivity while its reply keeps the merge from settling it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(NOW));
          const asks = mergedThread("asks-then-idle", {
            latestRunCompletedAt: DateTime.makeUnsafe("2026-08-26T10:00:00.000Z"),
          });
          const fixture = yield* makeHarness({
            snapshot: makeSnapshot([asks]),
            settings,
            runRecords: [records(asks, "Should I open the follow-up PR?")],
            checkSettlementReply: asksWhenQuestion,
          });
          yield* Effect.gen(function* () {
            const service = yield* ThreadSettlementService.make;
            yield* startHarness(service, fixture.activation, fixture.snapshotReads);
            assert.deepEqual(yield* Ref.get(fixture.commands), []);
            yield* sweepAgain(fixture, service, { sidebarAutoSettleAfterDays: 1 });
            expect(sources(yield* Ref.get(fixture.commands))).toEqual(
              new Map([[asks.id, "auto_inactivity"]]),
            );
            assert.equal((yield* Ref.get(fixture.replyChecks)).length, 1);
          }).pipe(Effect.scoped, Effect.provide(fixture.layer));
        }),
      ),
  );
});
describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("defers existing user-action waits while newly marked ones wake the thread", () => {
    const waiting = (markedAt: DateTime.Utc) =>
      shell({
        ...snoozed,
        pendingBackgroundTasks: [
          {
            taskId: "login",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: DateTime.formatIso(markedAt),
          },
        ],
      });
    expect(ThreadSettlementService.isSnoozed(waiting(snoozed.snoozedAt), NOW_MS)).toBe(true);
    expect(ThreadSettlementService.isSnoozed(waiting(at(-DAY_MS)), NOW_MS)).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});
