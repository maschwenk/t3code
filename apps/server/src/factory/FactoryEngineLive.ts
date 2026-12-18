// The engine's threads and pull requests as the server runs them.
import {
  CommandId,
  type ModelSelection,
  MessageId,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type PullRequestCheck,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { resolveTarget } from "../pullRequest/pullRequestTarget.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  FactoryEngineError,
  FactoryPullRequests,
  FactoryThreads,
  type FactoryWorkspace,
} from "./FactoryEngine.ts";
import type { FactoryThreadState } from "./factoryPlan.ts";

// A turn can run for hours; each wait is bounded so one that lost its event asks again.
const WAIT_SLICE = Duration.minutes(10);

const failed = (what: string) => (cause: unknown) =>
  new FactoryEngineError({
    reason: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  });

export const layerThreads = Layer.effect(
  FactoryThreads,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const launches = yield* ThreadLaunchService.ThreadLaunchService;
    const projects = yield* ProjectService.ProjectService;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const digest = yield* Digest.Digest;

    // Command and message ids derive from the engine's key, so a send asked for again after a
    // restart replays instead of sending twice.
    const idOf = Effect.fn("FactoryThreads.idOf")(function* (key: string) {
      const hash = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(key))
        .pipe(Effect.mapError(failed("Could not derive the message id")));
      return `factory:${Hex.encode(hash)}`;
    });

    const shellOf = Effect.fn("FactoryThreads.shellOf")(function* (threadId: ThreadId) {
      return yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
    });

    const refExists = (cwd: string, revision: string) =>
      git.resolveCommit({ cwd, revision }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

    /** The remote's default branch, as scheduled tasks start from it. */
    const defaultBaseRef = Effect.fn("FactoryThreads.defaultBaseRef")(function* (cwd: string) {
      const remote = yield* git
        .resolvePrimaryRemoteName(cwd)
        .pipe(Effect.orElseSucceed(() => null));
      const conventional = ["main", "master"];
      if (remote !== null) {
        const named = yield* git
          .resolveDefaultBranchName(cwd, remote)
          .pipe(Effect.orElseSucceed(() => null));
        for (const branch of named === null ? conventional : [named, ...conventional]) {
          if (yield* refExists(cwd, `refs/remotes/${remote}/${branch}`)) {
            return { baseRef: `${remote}/${branch}`, startFromOrigin: true };
          }
        }
      }
      for (const branch of conventional) {
        if (yield* refExists(cwd, `refs/heads/${branch}`)) {
          return { baseRef: branch, startFromOrigin: false };
        }
      }
      return { baseRef: "main", startFromOrigin: false };
    });

    const workspaceStrategy = Effect.fn("FactoryThreads.workspaceStrategy")(function* (
      workspace: FactoryWorkspace,
      workspaceRoot: string,
    ) {
      if (workspace.kind === "checkout") {
        return { type: "root" } satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
      }
      const base =
        workspace.baseRef === null
          ? yield* defaultBaseRef(workspaceRoot)
          : { baseRef: workspace.baseRef, startFromOrigin: false };
      return {
        type: "worktree",
        ...base,
      } satisfies OrchestrationV2ThreadLaunchWorkspaceStrategy;
    });

    return FactoryThreads.of({
      start: Effect.fn("FactoryThreads.start")(function* (input) {
        const project = yield* projects
          .getById(input.projectId)
          .pipe(Effect.mapError(failed("Could not read the project")));
        if (Option.isNone(project)) {
          return yield* new FactoryEngineError({
            reason: `Project ${input.projectId} no longer exists.`,
          });
        }
        const current = yield* serverSettings.getSettings.pipe(
          Effect.mapError(failed("Could not read settings")),
        );
        const defaults = resolveProjectSettings(current, input.projectId, project.value).settings;
        const id = `factory:start:${input.threadId}`;
        yield* launches
          .launch({
            commandId: CommandId.make(id),
            threadId: input.threadId,
            projectId: input.projectId,
            title: input.title,
            titleRenamed: true,
            modelSelection: input.model,
            runtimeMode: defaults.defaultRuntimeMode,
            interactionMode: "default",
            workspaceStrategy: yield* workspaceStrategy(
              input.workspace,
              project.value.workspaceRoot,
            ),
            initialMessage: { messageId: MessageId.make(id), text: input.prompt, attachments: [] },
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.mapError(failed("Could not start the thread")));
      }),
      send: Effect.fn("FactoryThreads.send")(function* (input) {
        const shell = yield* shellOf(input.threadId);
        if (shell === null || shell.deletedAt !== null) {
          return yield* new FactoryEngineError({
            reason: `Thread ${input.threadId} no longer exists.`,
          });
        }
        const id = yield* idOf(input.key);
        yield* threads
          .sendToThread({
            projectId: shell.projectId,
            commandId: CommandId.make(id),
            threadId: input.threadId,
            messageId: MessageId.make(id),
            text: input.text,
            attachments: [],
            mode: "queue",
            ...(input.model === undefined ? {} : { modelSelection: input.model }),
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.mapError(failed("Could not send to the thread")));
      }),
      interrupt: Effect.fn("FactoryThreads.interrupt")(function* (input) {
        const shell = yield* shellOf(input.threadId);
        if (shell === null || shell.activeRunId === null) return;
        yield* threads
          .interruptThread({
            projectId: shell.projectId,
            commandId: CommandId.make(yield* idOf(`interrupt:${input.key}:${input.threadId}`)),
            threadId: input.threadId,
            reason: "Its factory project was paused or cancelled.",
          })
          .pipe(Effect.mapError(failed("Could not stop the thread")));
      }),
      state: Effect.fn("FactoryThreads.state")(function* (threadId) {
        const shell = yield* shellOf(threadId);
        if (shell === null) return { kind: "missing" } satisfies FactoryThreadState;
        if (shell.deletedAt !== null) return { kind: "deleted" } satisfies FactoryThreadState;
        const running = shell.activeRunId !== null;
        return {
          kind: "live",
          running,
          waiting:
            (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
            (shell.runningSubagentCount ?? 0) > 0 ||
            shell.blockedOnThreadWait === true,
          latestRunId: shell.latestRunId,
          usageLimited: !running && shell.lastErrorClass === "usage_limit",
          model: shell.modelSelection,
          branch: shell.branch,
        } satisfies FactoryThreadState;
      }),
      waitIdle: Effect.fn("FactoryThreads.waitIdle")(function* (threadId) {
        while (true) {
          const shell = yield* shellOf(threadId);
          if (shell === null || shell.activeRunId === null) return;
          yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              runId: shell.activeRunId as RunId,
              timeoutMs: Duration.toMillis(WAIT_SLICE),
            })
            .pipe(Effect.mapError(failed("Could not wait for the thread")));
        }
      }),
      limited: Effect.fn("FactoryThreads.limited")(function* (model: ModelSelection) {
        const all = yield* providers.getProviders;
        const provider = all.find((entry) => entry.instanceId === model.instanceId);
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        return exhaustedUsageWindow(provider, now, model.model) !== undefined;
      }),
    });
  }),
);

const FAILING: ReadonlySet<PullRequestCheck["status"]> = new Set(["failure", "cancelled"]);
const PENDING: ReadonlySet<PullRequestCheck["status"]> = new Set(["pending", "action-required"]);

/** Checks the host marks required when it marks any, else all of them. */
export const gatingChecks = (checks: ReadonlyArray<PullRequestCheck>) => {
  const real = checks.filter((check) => check.placeholder !== true);
  const required = real.filter((check) => check.required === true);
  const gating = required.length > 0 ? required : real;
  const failing = gating.find((check) => FAILING.has(check.status));
  if (failing !== undefined) return { checks: "failing" as const, failingCheck: failing.name };
  return {
    checks: gating.some((check) => PENDING.has(check.status))
      ? ("pending" as const)
      : ("passing" as const),
    failingCheck: null,
  };
};

export const layerPullRequests = Layer.effect(
  FactoryPullRequests,
  Effect.gen(function* () {
    const pullRequests = yield* PullRequestService.PullRequestService;
    return FactoryPullRequests.of({
      status: Effect.fn("FactoryPullRequests.status")(function* (input) {
        const project = yield* pullRequests
          .addressedProject(input.projectId)
          .pipe(Effect.mapError(failed("Could not read the project's forge")));
        const target = yield* resolveTarget({ url: input.url }, project).pipe(
          Effect.mapError(failed("Not a pull request URL")),
        );
        const ref = {
          projectId: input.projectId,
          host: target.host,
          repository: target.repository,
          number: target.number,
        };
        const summary = yield* pullRequests
          .summary(ref)
          .pipe(Effect.mapError(failed("Could not read the pull request")));
        const checks = yield* pullRequests
          .checks(ref)
          .pipe(Effect.mapError(failed("Could not read the pull request's checks")));
        return {
          state: summary.state,
          conflicts: summary.mergeability === "conflicting",
          ...gatingChecks(checks?.checks ?? []),
        };
      }),
    });
  }),
);

export const layer = Layer.mergeAll(layerThreads, layerPullRequests);
