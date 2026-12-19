// Stand-ins for the threads and pull requests the engine drives, for engine tests.
import type { ModelSelection, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  FactoryEngineError,
  FactoryPullRequests,
  FactoryThreads,
  type FactoryWorkspace,
} from "./FactoryEngine.ts";
import type { FactoryPullRequestStatus } from "./factoryPlan.ts";

export interface FakeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  model: ModelSelection;
  readonly workspace: FactoryWorkspace;
  readonly prompt: string;
  readonly messages: Array<{ readonly text: string; readonly model: ModelSelection | undefined }>;
  /** A turn is under way: true from start and from each message until `endTurn`. */
  running: boolean;
  runs: number;
  deleted: boolean;
  usageLimited: boolean;
  readonly branch: string | null;
  /** Archived, its worktree removed. */
  retired: boolean;
  /** Its branch was deleted with the worktree. */
  branchDeleted: boolean;
}

/** Threads and pull requests in memory. Starting or messaging a thread begins a turn. */
export const makeFakeAgents = () => {
  const threads = new Map<string, FakeThread>();
  const startCalls: Array<ThreadId> = [];
  const sentKeys: Array<string> = [];
  const interrupted: Array<ThreadId> = [];
  const retired: Array<ThreadId> = [];
  const pullRequestReads: Array<string> = [];
  const pullRequests = new Map<string, FactoryPullRequestStatus>();
  const limitedModels = new Set<string>();
  /** Model ids whose threads fail to start, as a disabled provider or a wrong id would. */
  const brokenModels = new Set<string>();
  /** `id=value` options a provider refuses, so a thread started with one fails to start. */
  const brokenOptions = new Set<string>();
  const failsToStart = (model: ModelSelection) =>
    brokenModels.has(model.model) ||
    (model.options ?? []).some((option) =>
      brokenOptions.has(`${option.id}=${String(option.value)}`),
    );
  const idleWaiters = new Map<string, Deferred.Deferred<void>>();
  const messageWaiters: Array<{
    readonly threadId: string;
    readonly count: number;
    readonly done: Deferred.Deferred<void>;
  }> = [];
  const wakeMessageWaiters = () => {
    for (const waiter of messageWaiters.slice()) {
      if ((threads.get(waiter.threadId)?.messages.length ?? 0) < waiter.count) continue;
      messageWaiters.splice(messageWaiters.indexOf(waiter), 1);
      Deferred.doneUnsafe(waiter.done, Effect.void);
    }
  };

  const thread = (threadId: ThreadId | string | null | undefined): FakeThread => {
    const found = threadId == null ? undefined : threads.get(threadId);
    if (found === undefined) throw new Error(`No thread ${String(threadId)}`);
    return found;
  };

  const layer = Layer.mergeAll(
    Layer.succeed(
      FactoryThreads,
      FactoryThreads.of({
        start: (input) =>
          failsToStart(input.model)
            ? Effect.fail(new FactoryEngineError({ reason: `${input.model.model} did not start.` }))
            : Effect.sync(() => {
                startCalls.push(input.threadId);
                if (threads.has(input.threadId)) return;
                threads.set(input.threadId, {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  model: input.model,
                  workspace: input.workspace,
                  prompt: input.prompt,
                  messages: [],
                  running: true,
                  runs: 1,
                  deleted: false,
                  usageLimited: false,
                  branch: input.workspace.kind === "checkout" ? null : `branch/${input.threadId}`,
                  retired: false,
                  branchDeleted: false,
                });
              }),
        send: Effect.fn("FakeFactoryThreads.send")(function* (input) {
          const found = threads.get(input.threadId);
          if (found === undefined || found.deleted) {
            return yield* new FactoryEngineError({ reason: "No such thread." });
          }
          sentKeys.push(input.key);
          found.messages.push({ text: input.text, model: input.model });
          if (input.model !== undefined) found.model = input.model;
          found.running = true;
          found.usageLimited = false;
          found.runs += 1;
          wakeMessageWaiters();
        }),
        interrupt: (input) =>
          Effect.sync(() => {
            const found = threads.get(input.threadId);
            if (found === undefined) return;
            interrupted.push(input.threadId);
            found.running = false;
          }),
        retire: (input) =>
          Effect.sync(() => {
            const found = threads.get(input.threadId);
            if (found === undefined) return;
            retired.push(input.threadId);
            found.running = false;
            found.retired = true;
            found.branchDeleted = !input.keepBranch;
          }),
        state: (threadId) =>
          Effect.sync(() => {
            const found = threads.get(threadId);
            if (found === undefined) return { kind: "missing" as const };
            if (found.deleted) return { kind: "deleted" as const };
            return {
              kind: "live" as const,
              running: found.running,
              waiting: false,
              latestRunId: `${found.id}:run:${found.runs}`,
              usageLimited: found.usageLimited,
              model: found.model,
              branch: found.branch,
            };
          }),
        waitIdle: Effect.fn("FakeFactoryThreads.waitIdle")(function* (threadId) {
          if (threads.get(threadId)?.running !== true) return;
          const waiter = idleWaiters.get(threadId) ?? Deferred.makeUnsafe<void>();
          idleWaiters.set(threadId, waiter);
          yield* Deferred.await(waiter);
        }),
        limited: (model) => Effect.sync(() => limitedModels.has(model.model)),
      }),
    ),
    Layer.succeed(
      FactoryPullRequests,
      FactoryPullRequests.of({
        status: Effect.fn("FakeFactoryPullRequests.status")(function* (input) {
          pullRequestReads.push(input.url);
          const found = pullRequests.get(input.url);
          if (found === undefined) {
            return yield* new FactoryEngineError({ reason: "No such pull request." });
          }
          return found;
        }),
      }),
    ),
  );

  return {
    layer,
    threads,
    startCalls,
    sentKeys,
    interrupted,
    retired,
    pullRequestReads,
    limitedModels,
    brokenModels,
    brokenOptions,
    thread,
    /** The thread's turn ends; it waits for its next message. */
    endTurn: (threadId: ThreadId | string | null | undefined) => {
      const found = thread(threadId);
      found.running = false;
      const waiter = idleWaiters.get(found.id);
      idleWaiters.delete(found.id);
      if (waiter !== undefined) Deferred.doneUnsafe(waiter, Effect.void);
    },
    /** Waits until the thread has received `count` messages. */
    awaitMessages: (threadId: ThreadId | string, count: number) =>
      Effect.suspend(() => {
        if ((threads.get(threadId)?.messages.length ?? 0) >= count) return Effect.void;
        const done = Deferred.makeUnsafe<void>();
        messageWaiters.push({ threadId, count, done });
        return Deferred.await(done);
      }),
    /** The pull request at `url` from `headBranch`, open with pending checks unless `status` says. */
    setPullRequest: (
      url: string,
      status: Partial<FactoryPullRequestStatus> & Pick<FactoryPullRequestStatus, "headBranch">,
    ) => {
      pullRequests.set(url, {
        url,
        state: "open",
        ownRepository: true,
        headSha: null,
        mergeCommitSha: null,
        checks: "pending",
        failingCheck: null,
        conflicts: false,
        mergeQueueRemoval: null,
        ...status,
      });
    },
  };
};

export type FakeAgents = ReturnType<typeof makeFakeAgents>;
