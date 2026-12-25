import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type PullRequestComment,
  type PullRequestDetail,
  PullRequestOperationError,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { PullRequestWatchCondition } from "@t3tools/contracts/threadPullRequest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by pull request watch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
  Layer.provide(layerDatabase),
);

const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver, enabled: true },
        },
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  layerProjectionReplayTest,
).pipe(Layer.provide(NodeCrypto.layer));

const layerWatchSource = (
  overrides: Partial<PullRequestWatchReactor.PullRequestWatchSource["Service"]> = {},
) =>
  Layer.succeed(PullRequestWatchReactor.PullRequestWatchSource, {
    detail: () => Effect.die("unused PullRequestWatchSource.detail"),
    activity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      }),
    threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
    checks: () => Effect.die("unused PullRequestWatchSource.checks"),
    pollsChecks: () => false,
    watchFingerprint: () => Effect.succeed(null),
    invalidate: () => Effect.void,
    changes: () => Effect.succeed(Stream.never),
    withSharedProjectReads: (effect) => effect,
    ...overrides,
  });

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}) =>
  ({
    provider: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      checksAlwaysReport: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    viewerPermissions: {
      actions: [],
      comment: true,
      resolve: true,
      verdicts: [],
      requestReviewers: false,
    },
    projectId: input.projectId,
    projectTitle: "Watch wake",
    workspaceRoot: "/workspace/watch",
    repository: "pingdotgg/t3code",
    number: input.number,
    title: "Watched pull request",
    body: "",
    url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
    author: { login: "agent-user", name: null, avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: "feature",
    headSha: "abc1234def",
    baseBranch: "main",
    createdAt: input.at,
    updatedAt: input.at,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [{ name: "lint", status: "failure", description: null, url: null }],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewer: "agent-user",
  }) satisfies PullRequestDetail;

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

it.layer(layerTest)("PullRequestWatchReactor", (it) => {
  it.effect("links an issue, syncs its snapshot, and unlinks it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-issue-links");
      const projectId = ProjectId.make("issue-link-project");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("issue-link-create"),
        threadId,
        projectId,
        title: "Issue links",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = {
        tracker: IssueTrackerKind.make("github"),
        host: "GitHub.com",
        scope: "Pingdotgg/T3code",
        key: "42",
      };
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-1"),
        threadId,
        ...key,
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links",
        source: "manual",
      });
      // A second link of the same issue, spelled differently, is a no-op.
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-2"),
        threadId,
        ...key,
        host: "github.com",
        scope: "pingdotgg/t3code",
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links, renamed",
        source: "agent",
      });
      yield* worker.drain();
      const linked = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        linked?.issues?.map(({ host, scope, key, source, title }) => ({
          host,
          scope,
          key,
          source,
          title,
        })),
        [
          {
            host: "github.com",
            scope: "Pingdotgg/T3code",
            key: "42",
            source: "manual",
            title: "Issue links",
          },
        ],
      );
      yield* orchestrator.dispatch({
        type: "thread.issue.unlink",
        commandId: CommandId.make("issue-unlink"),
        threadId,
        ...key,
      });
      yield* worker.drain();
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.issues, []);
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.issues, []);
    }),
  );

  it.effect("starts, records, and stops a pull request watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("runtime-pull-request-watch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-start"),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "agent" },
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "agent",
      );
      const started = yield* watchOf;
      assert.isDefined(started);
      if (started === undefined) return;

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pr-watch-legacy-relink"),
        threadId,
        linkedPullRequest: { projectId: ProjectId.make("pr-watch-project"), ...key, url },
      });
      assert.deepEqual(yield* watchOf, started);

      const recorded = { ...started, headSha: "abc123", failedChecks: ["lint"], wakes: 1 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });
      assert.deepEqual(yield* watchOf, recorded);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(yield* watchOf, recorded);

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-stop"),
        threadId,
        ...key,
        watching: false,
      });
      const late = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-watch-late-record"),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: { ...recorded, wakes: 2 },
          wake: {
            messageId: MessageId.make("pr-watch-late-wake"),
            text: "Update",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);

      // A client start sends no CI state, so the link's last sync seeds it.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-watch-ci-running"),
        threadId,
        ...key,
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-02T12:30:00.000Z",
          checksState: "pending",
        },
        stack: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-client-start"),
        threadId,
        ...key,
        watching: true,
      });
      assert.isTrue((yield* watchOf)?.checksPending);
    }),
  );

  it.effect("archiving ends watches, and an archived thread cannot start one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-archive");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-archive-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-archive-project"),
        title: "Archive watched PR",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = {
        type: "thread.pull-request.watch" as const,
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" as const },
      };
      const watched = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch !== undefined,
      );
      yield* orchestrator.dispatch({
        ...watch,
        commandId: CommandId.make("pr-watch-archive-start"),
      });
      assert.isTrue(yield* watched);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("pr-watch-archive"),
        threadId,
      });
      assert.isFalse(yield* watched);
      const refused = yield* orchestrator
        .dispatch({ ...watch, commandId: CommandId.make("pr-watch-archive-restart") })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");

      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("pr-watch-unarchive"),
        threadId,
      });
      assert.isFalse(yield* watched);
    }),
  );

  // An agent that queues its PR and ends its turn planning post-merge work (check the deploy, open
  // the next PR) only gets another turn from this wake. The sync reactor usually stores the merged
  // snapshot before this reactor reads the host, so both paths must wake. A wake that can never be
  // delivered must still end the watch, or the watch would hold auto-settle forever.
  it.effect.each([
    { seenBy: "host read", deliverable: true },
    { seenBy: "link snapshot", deliverable: true },
    { seenBy: "link snapshot", deliverable: false },
  ] as const)(
    "a merge wakes the agent once and ends the watch: $seenBy (deliverable: $deliverable)",
    ({ seenBy, deliverable }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const id = `${seenBy === "host read" ? "read" : "snapshot"}-${deliverable}`;
        const threadId = ThreadId.make(`runtime-pull-request-watch-merged-${id}`);
        const projectId = ProjectId.make(`pr-watch-merged-project-${id}`);
        yield* seedProject({
          projectId,
          title: "Watch merged",
          workspaceRoot: "/workspace/watch-merged",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`pr-watch-merged-create-${id}`),
          threadId,
          projectId,
          title: "Watch merged",
          modelSelection: deliverable
            ? modelSelection
            : { ...modelSelection, instanceId: ProviderInstanceId.make("removed_instance") },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 21 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-merged-start-${id}`),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/21", source: "agent" },
        });
        if (seenBy === "link snapshot") {
          yield* orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`pr-watch-merged-sync-${id}`),
            threadId,
            ...key,
            snapshot: {
              state: "merged",
              title: "Watched pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: null,
              syncedAt: "2026-10-02T12:05:00.000Z",
              mergedAt: "2026-10-02T12:05:00.000Z",
            },
            stack: null,
          });
        }
        let reads = 0;
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: () => Effect.succeed(null),
                detail: (reference) =>
                  Effect.sync(() => {
                    if (reference.projectId === projectId) reads += 1;
                    return {
                      ...watchedPullRequestDetail({
                        projectId,
                        number: 21,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      state: "merged" as const,
                      mergedAt: "2026-10-02T12:05:00.000Z",
                    };
                  }),
                activity: () =>
                  Effect.succeed({
                    comments: [],
                    commentCount: 0,
                    commentsTruncated: false,
                    reviewThreads: [],
                    commits: [],
                  }),
              }),
            ),
          ),
        );
        const summaries = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
        );

        yield* reactor.sweep;
        yield* TestClock.adjust("10 minutes");
        yield* reactor.sweep;

        assert.isUndefined(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch,
        );
        assert.deepEqual(yield* summaries, deliverable ? ["#21: merged, stopped watching"] : []);
        assert.equal(reads, 1);
      }),
  );

  // regression: an approval 90 seconds before watch_pull_request never woke the agent, and the
  // checks-passed wake left it saying it still waited on review
  it.effect("wakes with an approval from just before the watch and where the PR stands", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-approved-before");
      const projectId = ProjectId.make("pr-watch-approved-before-project");
      yield* seedProject({
        projectId,
        title: "Watch approved before",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-approved-before-create"),
        threadId,
        projectId,
        title: "Watch approved before",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 278 };
      const watchOn = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-approved-before-${id}`),
          threadId,
          ...key,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/278", source: "agent" },
        });
      yield* TestClock.adjust("1 hour");
      yield* watchOn(true, "start");
      const started = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(started);
      const before = (seconds: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(Date.parse(started!.startedAt) - seconds * 1_000));
      const reviewBy = (login: string, at: string, body = ""): PullRequestComment => ({
        id: `review-${login}`,
        kind: "review",
        author: { login, name: null, avatarUrl: null },
        body,
        createdAt: at,
        url: null,
        path: null,
        reviewState: body === "" ? "APPROVED" : "COMMENTED",
      });
      const comments = [
        reviewBy("alice", before(30 * 60)),
        reviewBy("coderabbit", before(120), "Walkthrough of the change."),
        reviewBy("maintainer", before(88)),
      ];
      const detail: PullRequestDetail = {
        ...watchedPullRequestDetail({ projectId, number: key.number, at: before(600) }),
        reviewDecision: "approved",
        checks: [
          {
            name: "required-check",
            status: "success",
            description: null,
            url: null,
            required: true,
          },
        ],
      };
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () => Effect.succeed(detail),
              activity: () =>
                Effect.succeed({
                  comments,
                  commentCount: comments.length,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      const wakes = Effect.map(orchestrator.getThreadRecords(threadId, ["messages"]), (records) =>
        records.messages.filter((message) => message.notification !== undefined),
      );

      yield* reactor.sweep;
      const [wake, ...extra] = yield* wakes;
      assert.lengthOf(extra, 0);
      // Checks already green when the watch began are its baseline, not news.
      assert.equal(wake?.notification?.summary, "#278: new comments");
      const text = wake?.text ?? "";
      assert.include(text, "  - maintainer: APPROVED");
      assert.notInclude(text, "coderabbit");
      assert.include(text, "- Review: approved by alice, maintainer.");
      assert.include(text, "- Merge: no conflicts with main.");

      yield* TestClock.adjust("2 minutes");
      yield* reactor.sweep;
      assert.lengthOf(yield* wakes, 1);

      // Watching again does not repeat the approval the last watch reported.
      yield* watchOn(false, "stop");
      yield* watchOn(true, "again");
      yield* reactor.sweep;
      assert.lengthOf(yield* wakes, 1);
      yield* watchOn(false, "end");
    }),
  );

  it.effect("wakes once when a watched pull request merges, naming the merge commit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-merged");
      const projectId = ProjectId.make("pr-watch-merged-project");
      yield* seedProject({
        projectId,
        title: "Watch merged",
        workspaceRoot: "/workspace/watch-merged",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-merged-create"),
        threadId,
        projectId,
        title: "Watch merged",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-merged-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      });
      const observedLanes: Array<readonly [boolean, boolean]> = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.gen(function* () {
                  observedLanes.push([
                    yield* VcsProcess.Background,
                    yield* VcsProcess.BackgroundGitWork,
                  ]);
                  return {
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 15,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    state: "merged" as const,
                    mergedAt: "2026-10-02T12:00:00.000Z",
                    mergeCommitSha: "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9",
                    mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
                  };
                }),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      yield* reactor.sweep;
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;

      assert.isAtLeast(observedLanes.length, 1);
      assert.isTrue(observedLanes.every(([bg, bgGit]) => bg && bgGit));
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);
      const wakes = (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.filter(
        (message) => message.notification != null,
      );
      assert.deepEqual(
        wakes.map((message) => message.notification?.summary),
        ["#15: merged, stopped watching"],
      );
      assert.include(wakes[0]!.text, "merged into main by juliusmarminge as 3b2f958");
    }),
  );

  it.effect("baselines a new watch across restarts and reports later changes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-told");
      const projectId = ProjectId.make("pr-watch-told-project");
      yield* seedProject({
        projectId,
        title: "Watch told",
        workspaceRoot: "/workspace/watch-told",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-told-create"),
        threadId,
        projectId,
        title: "Watch told",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-told-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let headSha = "ad70160aaa";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha,
              checks: ["lint", "test"].map((name) => ({
                name,
                status: "success" as const,
                description: null,
                url: null,
                required: true,
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);
      const baseline = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(baseline?.headSha, headSha);
      assert.isTrue(baseline?.passed);
      assert.deepEqual(baseline?.passedChecks, ["lint", "test"]);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, []);

      headSha = "bbbbbbbbbb";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      yield* watch(false, "stop");
      yield* watch(true, "again");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      headSha = "cccccccccc";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, ["#12: checks passed", "#12: checks passed"]);
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["pending", "action-required"] as const)("recovers %s watches", (initialStatus) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-owed-${initialStatus}`);
      const projectId = ProjectId.make(`pr-watch-owed-project-${initialStatus}`);
      yield* seedProject({
        projectId,
        title: "Watch owed",
        workspaceRoot: "/workspace/watch-owed",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-owed-create-${initialStatus}`),
        threadId,
        projectId,
        title: "Watch owed",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-owed-${initialStatus}-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let remainingStatus: "pending" | "action-required" | "success" = initialStatus;
      const approval = initialStatus === "action-required";
      const runUrl = "https://github.com/pingdotgg/t3code/actions/runs/123";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          // GitHub's check rollup can stay unchanged while gated workflows have no jobs.
          watchFingerprint: () => Effect.succeed({ status: "unchanged", remarks: "" }),
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha: "ad70160aaa",
              checks: ["lint", "test"].map((name) => ({
                name,
                status: name === "test" ? remainingStatus : ("success" as const),
                description: null,
                url: name === "test" ? `${runUrl}/job/7` : null,
                required: name === "lint",
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const initial = approval ? ["#12: checks await approval"] : [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* worker.drain();
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [`${runUrl} test`] : ["test"],
      );
      // The fresh reactor reloads the nonempty obligation from the persisted watch.
      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      // A new watch on the same pull request knows what the last one told, and that its checks
      // were still running. A finished answer may be an older head's, so it reads again.
      yield* watch(false, "stop");
      yield* watch(true, "again");
      assert.strictEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.checksPending,
        approval ? undefined : true,
      );
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [`${runUrl} test`] : ["test"],
      );
      remainingStatus = "success";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* worker.drain();
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.owedChecks,
        [],
      );
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["forgejo", "github"] as const)(
    "polls running checks only without a live feed, even with cached PR detail: %s",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`watch-${kind}-checks`);
        const projectId = ProjectId.make(`watch-${kind}-project`);
        const live = kind === "github";
        const at = "2026-10-01T00:00:00.000Z";
        const project = {
          title: "Watched checks",
          workspaceRoot: `/workspace/watch-${kind}`,
          defaultModelSelection: null,
          createdAt: at,
        };
        yield* seedProject({ ...project, projectId });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-create`),
          threadId,
          projectId,
          title: project.title,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = {
          host: live ? "github.com" : "forge.example",
          repository: "team/repo",
          number: 470,
        };
        const url = `https://${key.host}/${key.repository}/${live ? "pull" : "pulls"}/${key.number}`;
        const setWatching = (watching: boolean) =>
          orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-${watching}`),
            threadId,
            ...key,
            watching,
            link: { url, source: "agent" },
          });
        const watch = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        const review: PullRequestComment = {
          id: "review",
          kind: "review",
          body: "Looks good.",
          author: { login: "reviewer", name: null, avatarUrl: null },
          createdAt: at,
          url: null,
          path: null,
          reviewState: null,
        };
        let status: "pending" | "success" = "pending";
        const checks = () => [{ name: "ci", status, description: null, url: null }];
        let probes = 0;
        let details = 0;
        const provider = fakePullRequestProvider(kind, {
          ...(live && { changeRequestEvents: () => Stream.never }),
          getChangeRequest: () => {
            details++;
            return Effect.succeed({
              ...watchedPullRequestDetail({ projectId, number: key.number, at }),
              url,
              reviewRequestLogins: [],
              checks: checks(),
            });
          },
          getChangeRequestChecks: () => {
            probes++;
            return Effect.succeed({ state: "open", checks: checks() });
          },
          getChangeRequestActivity: () =>
            Effect.succeed({
              comments: [review],
              commentCount: 1,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        });
        const { service } = yield* makePullRequestServiceHarness({
          projects: [
            {
              ...project,
              id: projectId,
              updatedAt: at,
              scripts: [],
              repositoryIdentity: {
                canonicalKey: `${key.host}/${key.repository}`,
                displayName: key.repository,
                provider: provider.kind,
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: `https://${key.host}/${key.repository}.git`,
                },
              },
            },
          ],
          providers: [provider],
        });
        const reactor = yield* PullRequestWatchReactor.makeWithSource(service).pipe(
          Effect.provide(NodeCrypto.layer),
        );
        const summaries = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
        );
        yield* reactor.start();
        // A watch started between sweeps sees a review and a still-running job.
        yield* TestClock.adjust("10 seconds");
        yield* setWatching(true);
        yield* TestClock.adjust("33 seconds");
        yield* worker.drain();
        assert.isTrue((yield* watch)?.checksPending);
        assert.deepEqual(yield* summaries, ["#470: new comments"]);
        assert.equal(probes, live ? 0 : 1);
        assert.equal(details, 1);
        // Only the commit status changes. At t=60 the detail cached at t=10 is still valid.
        status = "success";
        yield* TestClock.adjust("17 seconds");
        yield* worker.drain();
        assert.equal((yield* watch)?.checksPending, live);
        assert.deepEqual(
          yield* summaries,
          live ? ["#470: new comments"] : ["#470: new comments", "#470: checks passed"],
        );
        yield* TestClock.adjust("30 seconds");
        assert.equal(probes, live ? 0 : 2);
        yield* setWatching(false);
      }),
  );

  // regression: #23701 a head no check runs on never woke the watch
  it.effect(
    "reads a watched pull request when the host reports a change or the agent pushes, and wakes once per change",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-pull-request-watch-host-event");
        const projectId = ProjectId.make("pr-watch-host-event-project");
        yield* seedProject({
          projectId,
          title: "Watch host events",
          workspaceRoot: "/workspace/watch-host-event",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-host-event-create"),
          threadId,
          projectId,
          title: "Watch host events",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 15 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-start"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
        });

        let checks: PullRequestDetail["checks"] = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        let headSha = "aaaaaaaaaa";
        let fingerprints = 0;
        const events = yield* Queue.unbounded<void>();
        const following = yield* Deferred.make<void>();
        const detailReads = yield* Queue.unbounded<void>();
        let sharingReads = false;
        let feedSharedReads = false;
        let feedLanes: readonly [boolean, boolean] = [false, false];
        let feedStreamLanes: readonly [boolean, boolean] = [false, false];
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: () =>
              Queue.offer(detailReads, undefined).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 15,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                }),
              ),
            activity: () =>
              Effect.succeed({
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              }),
            // A fresh fingerprint every time, so every pass reads the detail.
            watchFingerprint: () =>
              Effect.sync(() => ({ status: String(++fingerprints), remarks: "" })),
            invalidate: () => Effect.void,
            changes: () =>
              Effect.gen(function* () {
                feedSharedReads = sharingReads;
                feedLanes = [yield* VcsProcess.Background, yield* VcsProcess.BackgroundGitWork];
                return Stream.fromEffectDrain(
                  Effect.gen(function* () {
                    feedStreamLanes = [
                      yield* VcsProcess.Background,
                      yield* VcsProcess.BackgroundGitWork,
                    ];
                    yield* Deferred.succeed(following, undefined);
                  }),
                ).pipe(Stream.concat(Stream.fromQueue(events)));
              }),
            withSharedProjectReads: (effect) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  sharingReads = true;
                }),
                () => effect,
                () =>
                  Effect.sync(() => {
                    sharingReads = false;
                  }),
              ),
          }),
        );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) =>
            messages.filter(
              (message) => message.notification !== undefined && message.notification !== null,
            ),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* reactor.start();
        // The feed starts after the first sweep has read the pull request.
        yield* Deferred.await(following);
        // Its project resolves with the sweep's shared reads, not once per pull request.
        assert.isTrue(feedSharedReads);
        assert.deepEqual(feedLanes, [true, true]);
        assert.deepEqual(feedStreamLanes, [true, true]);
        yield* Queue.take(detailReads);

        checks = [
          { name: "lint", status: "failure", description: null, url: null, required: true },
        ];
        yield* Queue.offer(events, undefined);
        // The clock never moves, so no sweep can be the one that reads the failure.
        yield* Queue.take(detailReads);
        // Nothing new: this read must compare against the watch the last one recorded.
        yield* Queue.offer(events, undefined);
        yield* Queue.take(detailReads);
        // A sweep waits for the change read in flight.
        yield* reactor.sweep;
        yield* worker.drain();
        const woken = yield* wakes;
        assert.lengthOf(woken, 1);
        assert.include(woken[0]!.notification?.summary ?? "", "failed");

        // The push triggers an immediate read, but the host still serves the previous
        // commit and now reports its checks passing.
        yield* Queue.clear(detailReads);
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        const push = (id: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request-watch.checks-reopen",
            commandId: CommandId.make(id),
            threadId,
            afterPush: true,
          });
        yield* push("pr-watch-host-event-push");
        yield* Queue.take(detailReads);
        // The second push still needs protection after the first one's grace expires.
        yield* TestClock.adjust("25 seconds");
        yield* push("pr-watch-second-push");
        yield* TestClock.adjust("6 seconds");
        yield* reactor.sweep;
        const watch = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        assert.isUndefined((yield* watch)?.checksPending);
        assert.lengthOf(yield* wakes, 1);

        headSha = "bbbbbbbbbb";
        checks = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        yield* reactor.sweep;
        assert.equal((yield* watch)?.headSha, headSha);
        assert.isTrue((yield* watch)?.checksPending);

        // A push to another branch will never change this pull request's head.
        yield* push("pr-watch-other-branch");
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.isFalse((yield* watch)?.checksPending);

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-end"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  const wakeCases = ["single page", "page failure", "top-level truncated"];
  it.effect.each(wakeCases)("wakes a watched thread once: %s", (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-wake-${mode}`);
      const projectId = ProjectId.make(`pr-watch-wake-project-${mode}`);
      yield* seedProject({
        projectId,
        title: "Watch wake",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-wake-create-${mode}`),
        threadId,
        projectId,
        title: "Watch wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`pr-watch-wake-link-${mode}`),
        threadId,
        ...key,
        url,
        source: "agent",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`pr-watch-wake-start-${mode}`),
        threadId,
        ...key,
        watching: true,
      });

      const at = "2026-10-02T12:00:00.000Z";
      const detail = watchedPullRequestDetail({ projectId, number: key.number, at });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);
      const remarkAt = (seconds: number) =>
        DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse(initialWatch.startedAt) + seconds * 1_000),
        );
      const remark: PullRequestComment = {
        id: "review-1",
        kind: "review-comment",
        author: { login: "reviewer", name: null, avatarUrl: null },
        body: "One more thing.",
        createdAt: remarkAt(3),
        url: null,
        path: "src/index.ts",
        reviewState: null,
      };
      const firstTen = Array.from({ length: 10 }, (_, index) => ({
        ...remark,
        id: `old-${index}`,
        createdAt: "1900-01-01T00:00:00.000Z",
      }));
      const eleventh = {
        ...remark,
        id: "reply-11",
        body: "Eleventh reply.",
        createdAt: remarkAt(1),
      };
      const twelfth = {
        ...remark,
        id: "reply-12",
        body: "Twelfth reply.",
        createdAt: remarkAt(2),
      };
      const incomplete = mode !== "single page" && mode !== "paginated" && mode !== "hidden reply";
      const overflow = mode === "top-level truncated";
      const cursors: Array<string | null> = [];
      let recovering = false;
      let pagesRead = 0;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () => Effect.succeed(detail),
              activity: (ref, read) => {
                if (overflow && ref.projectId === projectId) {
                  cursors.push(typeof read === "object" ? read.commentsAfter : null);
                }
                if (typeof read === "object") {
                  if (ref.projectId === projectId && cursors.length === 3) {
                    return Effect.fail(
                      new PullRequestOperationError({
                        operation: "activity",
                        detail: "Page unavailable",
                      }),
                    );
                  }
                  const middle = read.commentsAfter === "1000";
                  const last = {
                    ...remark,
                    id: "last",
                    body: "Last page.",
                    createdAt: eleventh.createdAt,
                  };
                  return Effect.succeed({
                    comments: [middle ? remark : last],
                    commentCount: 1,
                    commentsTruncated: middle || !recovering,
                    reviewThreadsTruncated: false,
                    ...((middle || !recovering) && {
                      nextRemarks: { commentsAfter: middle ? "2000" : "1000", reviewsAfter: null },
                    }),
                    reviewThreads: [],
                    commits: [],
                  });
                }
                return Effect.succeed({
                  comments:
                    mode === "single page"
                      ? [remark]
                      : overflow
                        ? Array.from({ length: 1_000 }, (_, index) => ({
                            ...firstTen[0]!,
                            id: String(index),
                          }))
                        : [...firstTen, { ...remark, kind: "issue-comment" }],
                  commentCount: mode === "single page" ? 1 : 13,
                  commentsTruncated: mode !== "single page",
                  ...(overflow
                    ? {
                        remarksReadAt: Date.parse(remark.createdAt),
                        nextRemarks: { commentsAfter: "1000", reviewsAfter: null },
                      }
                    : {}),
                  reviewThreadsTruncated: mode === "thread list truncated" && !recovering,
                  reviewThreads:
                    mode === "single page"
                      ? []
                      : [
                          {
                            id: "review-thread",
                            path: "src/index.ts",
                            line: 1,
                            side: "right",
                            isResolved: false,
                            isOutdated: false,
                            comments: firstTen,
                            commentCount: mode === "hidden reply" ? 13 : 12,
                            nextCommentsCursor: "after-10",
                          },
                        ],
                  commits: [],
                });
              },
              threadComments: (input) => {
                pagesRead += 1;
                assert.equal(input.threadId, "review-thread");
                if (input.cursor === "after-10") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                assert.equal(input.cursor, "after-11");
                if (!recovering && mode === "page failure") {
                  return Effect.fail(
                    new PullRequestOperationError({
                      operation: "threadComments",
                      detail: "Page unavailable",
                    }),
                  );
                }
                if (!recovering && mode === "repeated cursor") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                if (!recovering && mode === "missing comments") {
                  return Effect.succeed({ comments: [], nextCursor: null });
                }
                return Effect.succeed({
                  comments: [eleventh, twelfth],
                  nextCursor: null,
                  ...(mode === "hidden reply" ? { hiddenCount: 1 } : {}),
                });
              },
            }),
          ),
        ),
      );
      if (overflow) {
        // The watch clock is behind the host. A failed continuation retries, a cycle restarts.
        for (const expected of [null, "1000", "2000"]) {
          yield* reactor.sweep;
          assert.equal(cursors.at(-1), expected);
        }
      }
      if (incomplete) {
        yield* reactor.sweep;
        const held = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.equal(held?.remarksThrough, initialWatch?.remarksThrough);
        assert.deepEqual(held?.remarkIds, initialWatch?.remarkIds);
        assert.deepEqual(held?.failedChecks, ["lint"]);
        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.deepEqual(messages, []);
        yield* TestClock.adjust("1 millis");
        recovering = true;
      }
      yield* reactor.sweep;
      if (overflow) {
        yield* reactor.sweep;
        yield* reactor.sweep;
      }
      const pagesBefore = pagesRead;
      yield* reactor.sweep;
      assert.equal(pagesRead, pagesBefore);
      if (overflow) {
        assert.deepEqual(cursors, [null, "1000", "2000", "2000", null, "1000", "2000"]);
      }

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) =>
          message.notification === undefined ? [] : [message.notification.summary],
        ),
        ["#7: new comments"],
      );
      if (mode !== "single page") {
        const wake = messages.at(-1);
        assert.include(wake?.text ?? "", overflow ? "4 new comments" : "3 new comments");
        if (overflow) assert.include(wake?.text ?? "", "Last page.");
        assert.include(wake?.text ?? "", "Eleventh reply.");
        assert.include(wake?.text ?? "", "Twelfth reply.");
      }
      const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(watch?.remarksThrough, remark.createdAt);
      assert.deepEqual(watch?.remarkIds, [remark.id]);
      assert.deepEqual(
        { headSha: watch?.headSha, failedChecks: watch?.failedChecks, wakes: watch?.wakes },
        { headSha: "abc1234def", failedChecks: ["lint"], wakes: 1 },
      );
    }),
  );

  /** A routine comment, which never wakes the agent by itself. */
  const workflowComment = (body: string, createdAt: DateTime.Utc): PullRequestComment => ({
    id: `workflow-${DateTime.formatIso(createdAt)}`,
    kind: "issue-comment",
    author: { login: "github-actions", name: null, avatarUrl: null, isBot: true },
    body,
    createdAt: DateTime.formatIso(createdAt),
    url: `https://github.com/pingdotgg/t3code/pull/7#workflow-${DateTime.formatIso(createdAt)}`,
    path: null,
    reviewState: null,
  });

  const createWatchedThread = Effect.fnUntraced(function* (name: string, reopened = false) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`pr-wake-${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}-create`),
      threadId,
      projectId: ProjectId.make(`${threadId}-project`),
      title: "Watch wake",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`${threadId}-watch`),
      threadId,
      ...key,
      watching: true,
      link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
    });
    let watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
    assert.isDefined(watch);
    const snapshotSyncedAt = reopened
      ? DateTime.formatIso(yield* DateTime.now)
      : "2026-10-02T12:00:00.000Z";
    if (reopened) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`${threadId}-end-watch`),
        threadId,
        ...key,
        startedAt: watch.startedAt,
        watch: null,
      });
      yield* TestClock.adjust("1 millis");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-rewatch`),
        threadId,
        ...key,
        watching: true,
      });
      watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(watch);
    }
    return { threadId, key, watch, snapshotSyncedAt };
  });

  it.effect("combines new approvals behind a busy turn only for the same watched head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, key } = yield* createWatchedThread("approval-batches");
      let headSha = "aaaaaaaaaa";
      let checks: PullRequestDetail["checks"] = [];
      let comments: ReadonlyArray<PullRequestComment> = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              watchFingerprint: () =>
                Effect.sync(() => ({ status: headSha, remarks: `${comments.length}` })),
              activity: () =>
                Effect.sync(() => ({
                  comments,
                  commentCount: comments.length,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                })),
              detail: () =>
                Effect.sync(() => ({
                  ...watchedPullRequestDetail({
                    projectId: ProjectId.make(`${threadId}-project`),
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                })),
            }),
          ),
        ),
      );
      const approval = (name: string) => ({
        name,
        status: "action-required" as const,
        description: null,
        url: null,
      });
      const quietly = Effect.fnUntraced(function* (body: string) {
        yield* TestClock.adjust("1 second");
        comments = [...comments, workflowComment(body, yield* DateTime.now)];
        yield* reactor.sweep;
      });
      // Keep the first notification active while the next two arrive in separate sweeps.
      checks = [approval("Build")];
      yield* reactor.sweep;
      yield* quietly("Preview one is ready.");
      checks = [approval("Test")];
      yield* reactor.sweep;
      yield* quietly("Preview two is ready.");
      checks = [approval("Test"), approval("Preview")];
      yield* reactor.sweep;
      const notices = Effect.map(
        orchestrator.getThreadRecords(threadId, ["runs", "messages"]),
        ({ runs, messages }) =>
          runs.map((run) => ({
            status: run.status,
            text: messages.find((message) => message.id === run.userMessageId)?.text ?? "",
          })),
      );
      const pending = yield* notices;
      assert.deepEqual(
        pending.map((notice) => notice.status),
        ["starting", "queued"],
      );
      assert.include(pending[0]!.text, "Build");
      assert.notInclude(pending[0]!.text, "Preview");
      assert.include(pending[1]!.text, "Test");
      assert.include(pending[1]!.text, "Preview");
      assert.notInclude(pending[1]!.text, "Build");
      // Quiet news each wake carried is told once, in the one they became.
      const quiet =
        '- Since the last update, without waking you:\n  - github-actions: "Preview one';
      assert.lengthOf(pending[1]!.text.split(quiet), 2);
      assert.include(pending[1]!.text, '  - github-actions: "Preview two is ready."');

      checks = Array.from({ length: 28 }, (_, index) => approval(`Job ${index}`));
      yield* reactor.sweep;
      const batched = yield* notices;
      assert.lengthOf(batched, 2);
      assert.include(batched[1]!.text, "and 20 more");

      headSha = "bbbbbbbbbb";
      checks = [approval("Deploy")];
      yield* reactor.sweep;
      const pushed = yield* notices;
      assert.lengthOf(pushed, 3);
      assert.include(pushed[2]!.text, "Deploy");
      assert.notInclude(pushed[2]!.text, "Preview");
    }),
  );

  it.effect("holds a wake queued before a push until the watch reads the new head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const { threadId, key, watch } = yield* createWatchedThread("push-hold");
      const send = (name: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}-${name}`),
          text: name,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      const runOf = (name: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
          runs.find((run) => run.userMessageId === `${threadId}-${name}`),
        );
      const end = Effect.fnUntraced(function* (name: string) {
        const run = (yield* runOf(name))!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}-${name}-end`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}-${name}-end`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
      });
      const read = (headSha: string, wake?: string, checksPendingBefore?: boolean) =>
        orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-read-${wake ?? headSha}`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: { ...watch, headSha, checksPending: false, wakes: 1 },
          ...(checksPendingBefore === undefined ? {} : { checksPendingBefore }),
          ...(wake === undefined
            ? {}
            : {
                wake: {
                  messageId: MessageId.make(`${threadId}-${wake}`),
                  text: "Checks failed",
                  notification: {
                    source: { kind: "monitor" as const },
                    outcome: "updated" as const,
                    summary: "#7: checks failed",
                  },
                },
              }),
        });

      yield* send("work");
      yield* read("aaaaaaaaaa", "wake");
      yield* send("later");
      assert.equal((yield* runOf("wake"))?.status, "queued");
      // The agent pushes and ends its turn before the watch reads the new head.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: CommandId.make(`${threadId}-push`),
        threadId,
      });
      const laterId = (yield* runOf("later"))!.id;
      const beforeEnd = yield* eventSink.latestSequence({ threadId });
      yield* end("work");
      // The queue starts in its own fiber after the run ends; the replay cannot miss its event.
      yield* eventSink.stream({ threadId, afterSequence: beforeEnd }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === laterId &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      // The held wake lets later work go ahead of it.
      assert.equal((yield* runOf("wake"))?.status, "queued");
      assert.equal((yield* runOf("later"))?.status, "starting");

      yield* end("later");
      // A read that started before the push reports the old head, so its wake never starts.
      yield* Effect.flip(read("aaaaaaaaaa", "raced", false));
      assert.equal(yield* runOf("raced"), undefined);
      yield* read("bbbbbbbbbb");
      assert.equal((yield* runOf("wake"))?.status, "cancelled");
    }),
  );

  /** A watched pull request on a fake host, read by the real reactor into the real store. */
  const watchedHost = Effect.fnUntraced(function* (name: string) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(`pr-host-${name}`);
    const projectId = ProjectId.make(`${threadId}-project`);
    const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}-create`),
      threadId,
      projectId,
      title: "Watch",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    const host = {
      detail: { headSha: "aaaaaaaaaa", checks: [] } as Partial<PullRequestDetail>,
      comments: [] as Array<PullRequestComment>,
      /** Set, the conversation has a second page, which holds these. */
      laterPage: undefined as Array<PullRequestComment> | undefined,
      /** A review thread has more replies than its first page shows. */
      longThread: false,
      /** The host lists some of the conversation and offers no way to read the rest. */
      cutShort: false,
      down: false,
    };
    let revision = 0;
    const boot = PullRequestWatchReactor.makeFromSource.pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: ({ number }) =>
              host.down
                ? Effect.fail(
                    new PullRequestOperationError({
                      operation: "detail",
                      detail: "The host is down.",
                      cause: new Error("down"),
                    }),
                  )
                : Effect.succeed({
                    ...watchedPullRequestDetail({
                      projectId,
                      number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    ...host.detail,
                  }),
            activity: (_, read) =>
              Effect.map(DateTime.now, (now) => {
                const later = typeof read === "object";
                const comments = later ? (host.laterPage ?? []) : host.comments;
                const more = !later && host.laterPage !== undefined;
                return {
                  comments,
                  commentCount: comments.length,
                  commentsTruncated: more || host.longThread || host.cutShort,
                  reviewThreadsTruncated: false,
                  ...(!later && { remarksReadAt: DateTime.toEpochMillis(now) }),
                  ...(more && { nextRemarks: { commentsAfter: null, reviewsAfter: "page-2" } }),
                  reviewThreads: host.longThread
                    ? [
                        {
                          id: "long-thread",
                          path: "src/index.ts",
                          line: 1,
                          side: "right" as const,
                          isResolved: false,
                          isOutdated: false,
                          comments: [],
                          commentCount: 0,
                          nextCommentsCursor: "replies",
                        },
                      ]
                    : [],
                  commits: [],
                };
              }),
            watchFingerprint: () =>
              Effect.sync(() => ({ status: `${revision}`, remarks: `${revision}` })),
          }),
        ),
      ),
    );
    let reactor = yield* boot;
    const link = Effect.map(
      orchestrator.getThreadShell(threadId),
      (thread) => thread?.pullRequests?.[0],
    );
    let commands = 0;
    const commandId = () => CommandId.make(`${threadId}-${++commands}`);
    const runs = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs, messages }) =>
      runs.flatMap((run) => {
        const message = messages.find((candidate) => candidate.id === run.userMessageId);
        return message?.notification === undefined
          ? []
          : [{ run, status: run.status, text: message.text, notification: message.notification }];
      }),
    );
    return {
      threadId,
      host,
      link,
      runs,
      /** The user removes a wake that waits in the queue. */
      cancel: (runId: OrchestrationV2Run["id"]) =>
        orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: commandId(),
          threadId,
          runId,
        }),
      /** Changes the host, then lets the next two-minute sweep read it. */
      step: Effect.fnUntraced(function* (change: () => void = () => {}, minutes = 2) {
        change();
        revision++;
        yield* TestClock.adjust(`${minutes} minutes`);
        yield* reactor.sweep;
      }),
      /** A sweep on which the host reports nothing new. */
      quietStep: (minutes: number) =>
        TestClock.adjust(`${minutes} minutes`).pipe(Effect.andThen(reactor.sweep)),
      /** The server starts again: only what the store holds is left. */
      restart: Effect.map(boot, (next) => {
        reactor = next;
      }),
      watch: (
        condition?: PullRequestWatchCondition,
        options: { readonly number?: number; readonly until?: "merged" } = {},
      ) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: commandId(),
          threadId,
          ...key,
          number: options.number ?? key.number,
          watching: true,
          link: {
            url: `https://github.com/pingdotgg/t3code/pull/${options.number ?? key.number}`,
            source: "agent",
          },
          ...(options.until && { until: options.until }),
          ...(condition && { condition }),
        }),
      unwatch: Effect.suspend(() =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: commandId(),
          threadId,
          ...key,
          watching: false,
        }),
      ),
      push: Effect.suspend(() =>
        orchestrator.dispatch({
          type: "thread.pull-request-watch.checks-reopen",
          commandId: commandId(),
          threadId,
          afterPush: true,
        }),
      ),
      /** Gives the agent a turn, so wakes queue behind it. */
      work: Effect.suspend(() => {
        const id = commandId();
        return orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: id,
          threadId,
          messageId: MessageId.make(id),
          text: "work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      }),
      /** Ends every turn that is not waiting, and waits for the queue to settle after it. */
      endTurns: Effect.gen(function* () {
        const { runs } = yield* orchestrator.getThreadProjection(threadId);
        const now = yield* DateTime.now;
        for (const run of runs) {
          if (run.status === "queued" || run.completedAt !== null) continue;
          const id = commandId();
          yield* eventSink.commitCommand({
            commandId: id,
            threadId,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events: [
              {
                id: EventId.make(id),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
            effects: [],
          });
        }
        // Resuming the queue takes the same thread lock as the reaction to the ended turn.
        yield* orchestrator.dispatch({ type: "queue.resume", commandId: commandId(), threadId });
      }),
    };
  });

  const requiredCheck = (
    name: string,
    status: PullRequestDetail["checks"][number]["status"],
    required = true,
  ) => ({
    name,
    status,
    description: null,
    url: `https://ci.example/${name}`,
    required,
  });

  it.effect.each([
    "the next wake",
    "the merge notice",
    "a new watch",
    "a wake replaced after a push",
  ] as const)("tells quiet bot news once, in %s", (where) =>
    Effect.gen(function* () {
      const pr = yield* watchedHost(`quiet-${where.replaceAll(" ", "-")}`);
      const { host } = pr;
      const checks = (status: "pending" | "failure") => [requiredCheck("build", status)];
      const told = Effect.map(pr.runs, (wakes) =>
        wakes.filter(
          ({ status, text }) => status !== "cancelled" && text.includes("Preview is ready."),
        ),
      );
      host.detail = { headSha: "aaaaaaaaaa", checks: checks("pending") };
      yield* pr.watch();
      yield* pr.step();
      const now = yield* DateTime.now;
      yield* pr.step(() => {
        host.comments = [workflowComment("Preview is ready.", now)];
      });
      assert.deepEqual(yield* pr.runs, []);

      if (where === "a new watch") {
        yield* pr.unwatch;
        yield* pr.watch();
      }
      if (where === "a wake replaced after a push") {
        yield* pr.work;
        yield* pr.step(() => {
          host.detail = { headSha: "aaaaaaaaaa", checks: checks("failure") };
        });
        assert.lengthOf(yield* told, 1);
        // The agent pushes a fix, so the queued failure is dropped with the news it carried.
        yield* pr.push;
        yield* pr.step(() => {
          host.detail = { headSha: "bbbbbbbbbb", checks: checks("pending") };
        });
        yield* pr.endTurns;
        assert.deepEqual(yield* told, []);
      }
      yield* pr.step(() => {
        host.detail =
          where === "the merge notice"
            ? { state: "merged" }
            : { ...host.detail, checks: checks("failure") };
      });
      const wakes = yield* told;
      assert.lengthOf(wakes, 1);
      assert.include(
        wakes[0]!.text,
        '- Since the last update, without waking you:\n  - github-actions: "Preview is ready."',
      );
      // Told news stays told when the pull request is watched again.
      yield* pr.endTurns;
      yield* pr.unwatch;
      yield* pr.watch();
      yield* pr.step(() => {
        host.detail = { headSha: "cccccccccc", checks: checks("failure") };
      });
      assert.lengthOf(yield* told, 1);
    }),
  );

  const reviewOf = (
    login: string,
    reviewState: string,
    createdAt: DateTime.Utc,
    body = "",
  ): PullRequestComment => ({
    id: `${login}-${reviewState}-${DateTime.formatIso(createdAt)}`,
    kind: "review",
    author: { login, name: null, avatarUrl: null, ...(login.endsWith("-bot") && { isBot: true }) },
    body,
    createdAt: DateTime.formatIso(createdAt),
    url: `https://github.com/pingdotgg/t3code/pull/7#${login}-${reviewState}`,
    path: null,
    reviewState,
  });

  // One pull request's week: CI starts, a bot passes it, a cancelled run gives way to a newer one,
  // a person comments, the required checks pass before an optional one, and a person approves.
  const replay = Effect.fnUntraced(function* (name: string, condition?: PullRequestWatchCondition) {
    const pr = yield* watchedHost(name);
    const { host } = pr;
    host.detail = {
      headSha: "aaaaaaaaaa",
      reviewDecision: "review-required",
      checks: [requiredCheck("build", "pending"), requiredCheck("lint", "pending", false)],
    };
    yield* pr.watch(condition);
    const steps: ReadonlyArray<(now: DateTime.Utc) => void> = [
      () => {},
      (now) => {
        host.comments = [...host.comments, reviewOf("review-bot", "APPROVED", now)];
      },
      () => {
        host.detail = {
          ...host.detail,
          checks: [requiredCheck("build", "cancelled"), requiredCheck("lint", "pending", false)],
        };
      },
      () => {
        host.detail = {
          ...host.detail,
          checks: [requiredCheck("build", "pending"), requiredCheck("lint", "pending", false)],
        };
      },
      (now) => {
        host.comments = [...host.comments, reviewOf("reviewer", "COMMENTED", now, "Nice.")];
      },
      () => {
        host.detail = {
          ...host.detail,
          checks: [requiredCheck("build", "success"), requiredCheck("lint", "pending", false)],
        };
      },
      () => {
        host.detail = {
          ...host.detail,
          checks: [requiredCheck("build", "success"), requiredCheck("lint", "success", false)],
        };
      },
      (now) => {
        host.detail = { ...host.detail, reviewDecision: "approved" };
        host.comments = [...host.comments, reviewOf("maintainer", "APPROVED", now)];
      },
    ];
    for (const change of steps) {
      const now = yield* DateTime.now;
      yield* pr.step(() => change(now));
      yield* pr.endTurns;
    }
    return { wakes: yield* pr.runs, link: yield* pr.link };
  });

  it.effect("replays one pull request's events: a wake per change, or one with a condition", () =>
    Effect.gen(function* () {
      const plain = yield* replay("replay-plain");
      assert.deepEqual(
        plain.wakes.map(({ notification }) => notification.summary),
        [
          "#7: checks failed",
          "#7: new comments",
          "#7: checks passed",
          "#7: checks passed",
          "#7: new comments",
        ],
      );
      assert.isDefined(plain.link?.watch);

      const waited = yield* replay("replay-condition", {
        anyOf: ["checks-passed-and-approved", "changes-requested"],
      });
      assert.deepEqual(
        waited.wakes.map(({ notification }) => notification.summary),
        ["#7: required checks passed and approved, stopped watching"],
      );
      const { text } = waited.wakes[0]!;
      assert.include(text, "- The 1 required check that has reported passed on aaaaaaa, as of ");
      assert.include(text, "- Approved by review-bot, maintainer.");
      // What happened on the way is told once, in that one message.
      assert.include(text, "- Since you last looked:");
      assert.include(text, "  - review-bot: APPROVED ");
      assert.include(text, "  - Checks failed on aaaaaaa: build (cancelled)");
      assert.include(text, '  - reviewer: "Nice."');
      assert.isUndefined(waited.link?.watch);
    }),
  );

  it.effect.each([
    {
      name: "checks-passed",
      detail: {
        checks: [requiredCheck("build", "success"), requiredCheck("lint", "pending", false)],
      },
      evidence: "- The 1 required check that has reported passed on aaaaaaa, as of ",
    },
    {
      name: "check-failed",
      detail: { checks: [requiredCheck("build", "failure"), requiredCheck("e2e", "pending")] },
      evidence: "  - build https://ci.example/build",
    },
    {
      name: "changes-requested",
      detail: { reviewDecision: "changes-requested", checks: [requiredCheck("build", "pending")] },
      evidence: "- Changes were requested on aaaaaaa, as of ",
    },
    {
      name: "left-merge-queue",
      detail: { checks: [requiredCheck("build", "success")] },
      evidence: "- It was removed from the merge queue without merging: failed_checks on aaaaaaa",
    },
    {
      name: "merged-or-closed",
      detail: { state: "merged", mergeCommitSha: "ccccccccccc" },
      evidence: "- It was merged into main as ccccccc, as of ",
    },
  ] as const)("wakes at once, and once, when $name already holds as the watch is set", (input) =>
    Effect.gen(function* () {
      const pr = yield* watchedHost(`already-${input.name}`);
      const removedAt = DateTime.formatIso(yield* DateTime.now);
      pr.host.detail = {
        headSha: "aaaaaaaaaa",
        ...input.detail,
        ...(input.name === "left-merge-queue" && {
          mergeQueueRemoval: { id: "removal", removedAt, reason: "failed_checks" },
        }),
      };
      yield* pr.watch({ anyOf: [input.name] });
      yield* pr.step();
      yield* pr.step(() => {
        pr.host.detail = { ...pr.host.detail, isDraft: true };
      });
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]!.text, input.evidence);
      const link = yield* pr.link;
      assert.isUndefined(link?.watch);
      assert.isDefined(link?.endedWatch);
    }),
  );

  it.effect("does not fire a check failure only an optional check has", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("optional-failure");
      pr.host.detail = {
        checks: [requiredCheck("build", "pending"), requiredCheck("lint", "failure", false)],
      };
      yield* pr.watch({ anyOf: ["check-failed"] });
      yield* pr.step();
      assert.deepEqual(yield* pr.runs, []);
      assert.isDefined((yield* pr.link)?.watch);
    }),
  );

  it.effect("ends a wait whose outcomes a merge made impossible", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("impossible");
      pr.host.detail = { checks: [requiredCheck("build", "pending")] };
      yield* pr.watch({ anyOf: ["checks-passed-and-approved"] });
      yield* pr.step();
      yield* pr.step(() => {
        pr.host.detail = { ...pr.host.detail, state: "merged" };
      });
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]!.text, "- It was merged into main, as of ");
      assert.include(wakes[0]!.text, "can no longer happen: required checks passed and approved.");
      assert.isUndefined((yield* pr.link)?.watch);
    }),
  );

  it.effect("fires the deadline when nothing changed, saying what is still missing", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("deadline");
      pr.host.detail = {
        headSha: "aaaaaaaaaa",
        reviewDecision: "review-required",
        checks: [requiredCheck("build", "success"), requiredCheck("e2e", "failure")],
      };
      const deadline = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 9 }));
      yield* pr.watch({ anyOf: ["checks-passed-and-approved"], deadline });
      yield* pr.step();
      yield* pr.quietStep(4);
      assert.deepEqual(yield* pr.runs, []);
      yield* pr.quietStep(4);
      yield* pr.quietStep(4);
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 1);
      const { text, notification } = wakes[0]!;
      assert.equal(notification.summary, "#7: deadline passed, stopped watching");
      assert.include(text, "Still missing on aaaaaaa, as of ");
      assert.include(text, "- Failed required checks:\n  - e2e https://ci.example/e2e");
      assert.include(text, "- Not approved yet.");
      assert.isUndefined((yield* pr.link)?.watch);
    }),
  );

  it.effect("fires the deadline while the host cannot be reached, however long that lasts", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("deadline-down");
      pr.host.detail = { checks: [requiredCheck("build", "pending")] };
      const deadline = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 30 }));
      yield* pr.watch({ anyOf: ["checks-passed"], deadline });
      yield* pr.step();
      pr.host.down = true;
      // More failed reads than end an ordinary watch.
      for (let sweep = 0; sweep < 12; sweep++) yield* pr.step();
      assert.deepEqual(yield* pr.runs, []);
      yield* pr.step(undefined, 6);
      yield* pr.step();
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]!.text, "could not read the pull request from the host");
      assert.include(wakes[0]!.text, "Its last read was at ");
      assert.isUndefined((yield* pr.link)?.watch);
    }),
  );

  it.effect("retests a wake that waited behind a busy agent, as its turn starts", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("busy");
      const statuses = Effect.map(pr.runs, (wakes) => wakes.map(({ status }) => status));
      pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "success")] };
      yield* pr.work;
      yield* pr.watch({ anyOf: ["checks-passed", "check-failed"] });
      yield* pr.step();
      assert.deepEqual(yield* statuses, ["queued"]);
      // An unchanged answer sends nothing more while the first wake waits.
      yield* pr.step();
      assert.deepEqual(yield* statuses, ["queued"]);
      assert.isDefined((yield* pr.link)?.watch?.met);

      // The agent pushes, so the pass was the old commit's: its wake is dropped, not delivered.
      yield* pr.push;
      yield* pr.step(() => {
        pr.host.detail = { headSha: "bbbbbbbbbb", checks: [requiredCheck("build", "pending")] };
      });
      yield* pr.endTurns;
      assert.deepEqual(yield* statuses, ["cancelled"]);
      assert.isUndefined((yield* pr.link)?.watch?.met);

      // The wait goes on, and fires for the new commit once.
      yield* pr.step(() => {
        pr.host.detail = { headSha: "bbbbbbbbbb", checks: [requiredCheck("build", "failure")] };
      });
      const wakes = yield* pr.runs;
      assert.deepEqual(yield* statuses, ["cancelled", "starting"]);
      assert.include(wakes[1]!.text, "- A required check failed on bbbbbbb, as of ");
      assert.include(wakes[1]!.text, "  - New commit bbbbbbb, was aaaaaaa");
      assert.isUndefined((yield* pr.link)?.watch);
    }),
  );

  it.effect("replaces a waiting wake when the new commit meets the condition differently", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("busy-replaced");
      pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "failure")] };
      yield* pr.work;
      yield* pr.watch({ anyOf: ["checks-passed", "check-failed"] });
      yield* pr.step();
      yield* pr.step(() => {
        pr.host.detail = { headSha: "bbbbbbbbbb", checks: [requiredCheck("build", "success")] };
      });
      yield* pr.endTurns;
      const wakes = yield* pr.runs;
      assert.deepEqual(
        wakes.map(({ status }) => status),
        ["starting"],
      );
      assert.include(
        wakes[0]!.text,
        "- The 1 required check that has reported passed on bbbbbbb, as of ",
      );
      assert.isUndefined((yield* pr.link)?.watch);
    }),
  );

  it.effect("delivers a wake that still holds after the wait, and only then ends the watch", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("busy-holds");
      pr.host.detail = { checks: [requiredCheck("build", "success")] };
      yield* pr.work;
      yield* pr.watch({ anyOf: ["checks-passed"] });
      yield* pr.step();
      assert.isDefined((yield* pr.link)?.watch);
      yield* pr.endTurns;
      assert.deepEqual(
        (yield* pr.runs).map(({ status }) => status),
        ["starting"],
      );
      assert.isUndefined((yield* pr.link)?.watch);
      yield* pr.step();
      assert.lengthOf(yield* pr.runs, 1);
    }),
  );

  it.effect("waits again after a fix without firing on what it already told", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("again");
      const condition: PullRequestWatchCondition = {
        anyOf: ["checks-passed-and-approved", "check-failed", "changes-requested"],
      };
      pr.host.detail = {
        headSha: "aaaaaaaaaa",
        reviewDecision: "changes-requested",
        checks: [requiredCheck("build", "failure")],
      };
      pr.host.comments = [reviewOf("reviewer", "CHANGES_REQUESTED", yield* DateTime.now)];
      yield* pr.watch(condition);
      yield* pr.step();
      assert.lengthOf(yield* pr.runs, 1);
      // The agent pushes and waits again, while the host still answers with the old commit.
      yield* pr.push;
      yield* TestClock.adjust("5 seconds");
      yield* pr.watch(condition);
      yield* pr.step(undefined, 0);
      assert.lengthOf(yield* pr.runs, 1);
      // The standing change request is old news on the new commit.
      yield* pr.step(() => {
        pr.host.detail = {
          ...pr.host.detail,
          headSha: "bbbbbbbbbb",
          checks: [requiredCheck("build", "pending")],
        };
      });
      assert.lengthOf(yield* pr.runs, 1);
      const again = reviewOf("reviewer", "CHANGES_REQUESTED", yield* DateTime.now, "Still wrong.");
      yield* pr.endTurns;
      yield* pr.step(() => {
        pr.host.comments = [...pr.host.comments, again];
      });
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 2);
      assert.include(wakes[1]!.text, "- Changes were requested by reviewer on bbbbbbb, as of ");
      assert.include(wakes[1]!.text, '  - reviewer: "Still wrong."');
    }),
  );

  // The two shapes a long conversation reads in: top-level pages, and a thread with more replies.
  it.effect.each(["pages", "a long thread"] as const)(
    "sees reviews in a conversation read in %s after an earlier watch",
    (shape) =>
      Effect.gen(function* () {
        const pr = yield* watchedHost(`long-${shape.replaceAll(" ", "-")}`);
        const { host } = pr;
        const old = reviewOf("reader", "COMMENTED", yield* DateTime.now, "Looks interesting.");
        const reviews = (...added: ReadonlyArray<PullRequestComment>) => {
          if (shape === "pages") host.laterPage = [old, ...added];
          else host.comments = [old, ...added];
        };
        host.longThread = shape === "a long thread";
        reviews();
        // No review rule, so only the reviews themselves say who approved.
        host.detail = { reviewDecision: null, checks: [requiredCheck("build", "pending")] };
        yield* pr.watch();
        for (let sweep = 0; sweep < 3; sweep++) yield* pr.step();
        yield* pr.watch({ anyOf: ["checks-passed-and-approved", "changes-requested"] });
        for (let sweep = 0; sweep < 3; sweep++) yield* pr.step();
        assert.deepEqual(yield* pr.runs, []);

        const refused = reviewOf("reviewer", "CHANGES_REQUESTED", yield* DateTime.now, "Split it.");
        for (let sweep = 0; sweep < 3; sweep++) yield* pr.step(() => reviews(refused));
        const first = yield* pr.runs;
        assert.lengthOf(first, 1);
        assert.include(first[0]!.text, "- Changes were requested by reviewer on ");
        assert.include(first[0]!.text, '  - reviewer: "Split it."');

        // The same reviewer approves the fix, and an unchanged approval still counts later.
        yield* pr.endTurns;
        yield* pr.watch({ anyOf: ["checks-passed-and-approved", "changes-requested"] });
        const approved = reviewOf("reviewer", "APPROVED", yield* DateTime.now);
        for (let sweep = 0; sweep < 3; sweep++) yield* pr.step(() => reviews(refused, approved));
        assert.lengthOf(yield* pr.runs, 1);
        for (let sweep = 0; sweep < 3; sweep++) {
          yield* pr.step(() => {
            host.detail = { ...host.detail, checks: [requiredCheck("build", "success")] };
          });
        }
        const wakes = yield* pr.runs;
        assert.lengthOf(wakes, 2);
        assert.include(wakes[1]!.text, "- Approved by reviewer.");
      }),
  );

  it.effect("adds news that arrives behind a busy agent to the wake waiting there", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("busy-news");
      const { host } = pr;
      const waiting = Effect.map(pr.runs, (wakes) =>
        wakes.filter(({ status }) => status === "queued"),
      );
      host.detail = {
        checks: [requiredCheck("build", "failure"), requiredCheck("e2e", "pending")],
      };
      yield* pr.work;
      yield* pr.watch({ anyOf: ["check-failed"] });
      yield* pr.step();
      assert.lengthOf(yield* waiting, 1);
      const comment = reviewOf("reviewer", "COMMENTED", yield* DateTime.now, "Don't merge yet.");
      yield* pr.step(() => {
        host.comments = [comment];
      });
      yield* pr.step(() => {
        host.detail = { ...host.detail, mergeability: "conflicting" };
      });
      // Another required check fails too, which is the outcome itself with more evidence.
      yield* pr.step(() => {
        host.detail = {
          ...host.detail,
          checks: [requiredCheck("build", "failure"), requiredCheck("e2e", "failure")],
        };
      });
      // Nothing new leaves the waiting wake alone.
      const before = yield* pr.runs;
      yield* pr.step();
      assert.lengthOf(yield* pr.runs, before.length);

      yield* pr.endTurns;
      const wakes = (yield* pr.runs).filter(({ status }) => status !== "cancelled");
      assert.deepEqual(
        wakes.map(({ status }) => status),
        ["starting"],
      );
      const { text } = wakes[0]!;
      assert.include(text, "  - build https://ci.example/build");
      assert.include(text, "  - e2e https://ci.example/e2e");
      assert.include(text, '  - reviewer: "Don\'t merge yet."');
      assert.include(text, "  - The branch now conflicts with main.");
      assert.isUndefined((yield* pr.link)?.watch);

      // It was told, so the next watch does not repeat it.
      yield* pr.endTurns;
      yield* pr.watch({ anyOf: ["merged-or-closed"] });
      yield* pr.step(() => {
        host.detail = { state: "merged" };
      });
      assert.notInclude((yield* pr.runs).at(-1)!.text, "Don't merge yet.");
    }),
  );

  it.effect("goes back to waking on every change when watched again without a condition", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("plain-again");
      const { host } = pr;
      host.detail = {
        headSha: "aaaaaaaaaa",
        checks: [requiredCheck("build", "pending"), requiredCheck("e2e", "pending")],
      };
      yield* pr.watch({ anyOf: ["checks-passed"] }, { until: "merged" });
      yield* pr.step();
      const comment = reviewOf("reviewer", "COMMENTED", yield* DateTime.now, "Nice.");
      yield* pr.step(() => {
        host.comments = [comment];
      });
      yield* TestClock.adjust("1 second");
      yield* pr.watch();
      const plain = (yield* pr.link)?.watch;
      assert.isUndefined(plain?.condition);
      assert.equal(plain?.until, "merged");
      yield* pr.step(() => {
        host.detail = {
          ...host.detail,
          checks: [requiredCheck("build", "failure"), requiredCheck("e2e", "pending")],
        };
      });
      const [wake, ...others] = yield* pr.runs;
      assert.deepEqual(others, []);
      assert.include(wake!.text, "- Checks failed on aaaaaaa:");
      // What the wait had kept is told with it.
      assert.include(wake!.text, '  - reviewer: "Nice."');
      assert.isDefined((yield* pr.link)?.watch);
    }),
  );

  it.effect.each(["replaced", "replaced twice", "unwatched", "removed from the queue"] as const)(
    "fires for a change request that a wait kept to itself, once it is %s",
    (how) =>
      Effect.gen(function* () {
        const pr = yield* watchedHost(`kept-${how.replaceAll(" ", "-")}`);
        const { host } = pr;
        host.detail = {
          reviewDecision: "review-required",
          checks: [requiredCheck("build", "pending")],
        };
        yield* pr.watch({ anyOf: ["checks-passed"] });
        yield* pr.step();
        const refused = reviewOf("reviewer", "CHANGES_REQUESTED", yield* DateTime.now, "Split it.");
        yield* pr.step(() => {
          host.detail = { ...host.detail, reviewDecision: "changes-requested" };
          host.comments = [refused];
        });
        assert.deepEqual(yield* pr.runs, []);
        if (how === "unwatched") yield* pr.unwatch;
        if (how === "replaced twice") {
          yield* TestClock.adjust("1 second");
          yield* pr.watch();
        }
        if (how === "removed from the queue") {
          yield* pr.work;
          yield* pr.step(() => {
            host.detail = { ...host.detail, checks: [requiredCheck("build", "success")] };
          });
          const [queued] = yield* pr.runs;
          assert.equal(queued?.status, "queued");
          yield* pr.cancel(queued!.run.id);
          // Its one wake was dismissed, so the watch is over instead of silent.
          assert.isUndefined((yield* pr.link)?.watch);
          yield* pr.endTurns;
        }
        yield* TestClock.adjust("1 second");
        yield* pr.watch({ anyOf: ["changes-requested"] });
        yield* pr.step();
        const wakes = (yield* pr.runs).filter(({ status }) => status !== "cancelled");
        assert.lengthOf(wakes, 1);
        assert.include(wakes[0]!.text, "- Changes were requested by reviewer on ");
        assert.include(wakes[0]!.text, '  - reviewer: "Split it."');
      }),
  );

  // Each way out of a wait, for news it kept and for the outcome itself behind a busy agent.
  it.effect.each([
    "kept, then replaced",
    "kept, then unwatched",
    "met, then replaced",
    "met, then unwatched",
    "met, then removed from the queue",
    "met and over, then replaced",
  ] as const)("tells an ordinary watch once what a wait saw: %s", (how) =>
    Effect.gen(function* () {
      const pr = yield* watchedHost(`switch-${how.replaceAll(/\W+/g, "-")}`);
      const { host } = pr;
      const met = how.startsWith("met");
      const live = Effect.map(pr.runs, (wakes) =>
        wakes.filter(({ status }) => status !== "cancelled"),
      );
      host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
      yield* pr.work;
      yield* pr.watch({ anyOf: [met ? "check-failed" : "checks-passed"] });
      yield* pr.step();
      const comment = reviewOf("reviewer", "COMMENTED", yield* DateTime.now, "Bug in auth.ts.");
      yield* pr.step(() => {
        host.detail = {
          ...host.detail,
          checks: [requiredCheck("build", "failure")],
          mergeability: "conflicting",
        };
        host.comments = [comment];
      });
      assert.lengthOf(yield* live, met ? 1 : 0);
      if (how === "met and over, then replaced") {
        yield* pr.step(() => {
          host.detail = { ...host.detail, checks: [requiredCheck("build", "pending")] };
        });
      }
      if (how === "met, then removed from the queue") yield* pr.cancel((yield* live)[0]!.run.id);
      if (how.endsWith("unwatched")) yield* pr.unwatch;
      yield* TestClock.adjust("1 second");
      yield* pr.watch();
      yield* pr.step();
      yield* pr.endTurns;
      const wakes = yield* live;
      assert.lengthOf(wakes, 1);
      const { text } = wakes[0]!;
      assert.match(text, /failed on aaaaaaa[^\n]*: build/);
      assert.include(text, "  - The branch now conflicts with main.");
      assert.include(text, '  - reviewer: "Bug in auth.ts."');
      assert.include(text, "which T3 Code is watching for you");
      // Told once, and the watch goes on.
      yield* pr.endTurns;
      yield* pr.step();
      yield* pr.step();
      assert.lengthOf(yield* live, 1);
      assert.isDefined((yield* pr.link)?.watch);
    }),
  );

  it.effect.each([
    "merges while its wake waits",
    "recovers after a restart cut its wake",
    "recovers after the agent set the same wait again",
  ] as const)("still tells of a failure when the pull request %s", (how) =>
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const pr = yield* watchedHost(`over-${how.replaceAll(" ", "-")}`);
      const { host } = pr;
      const restarts = how.includes("restart");
      const condition: PullRequestWatchCondition = { anyOf: ["check-failed", "merged-or-closed"] };
      host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
      if (!restarts) yield* pr.work;
      yield* pr.watch(condition);
      yield* pr.step();
      yield* pr.step(() => {
        host.detail = { ...host.detail, checks: [requiredCheck("build", "failure")] };
      });
      assert.equal((yield* pr.runs)[0]?.status, restarts ? "starting" : "queued");
      if (how.startsWith("recovers")) {
        yield* TestClock.adjust("1 second");
        if (restarts) {
          yield* recovery.reconcile("startup");
          yield* pr.restart;
        } else yield* pr.watch(condition);
        yield* pr.step(() => {
          host.detail = { ...host.detail, checks: [requiredCheck("build", "success")] };
        });
      }
      yield* pr.step(() => {
        host.detail = { state: "merged" };
      });
      yield* pr.endTurns;
      const wakes = (yield* pr.runs).filter(({ status }) => status !== "cancelled");
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]!.text, "- It was merged into main");
      assert.match(wakes[0]!.text, / {2}- A required check failed on aaaaaaa, as of [^\n]*: build/);
    }),
  );

  it.effect("after a wait, an ordinary watch wakes for just what a fresh one does", () =>
    Effect.gen(function* () {
      const later = Effect.fnUntraced(function* (from: "fresh" | "a wait") {
        const pr = yield* watchedHost(`parity-${from.replaceAll(" ", "-")}`);
        const { host } = pr;
        const checks = (
          build: "pending" | "success" | "failure",
          lint: "pending" | "success" | "failure" = "success",
        ) => [requiredCheck("build", build), requiredCheck("lint", lint, false)];
        host.detail = { headSha: "aaaaaaaaaa", checks: checks("pending") };
        if (from === "a wait") yield* pr.watch({ anyOf: ["merged-or-closed"] });
        yield* pr.step();
        yield* pr.step(() => {
          host.detail = {
            ...host.detail,
            checks: checks("failure", "failure"),
            mergeability: "conflicting",
          };
        });
        yield* TestClock.adjust("1 second");
        yield* pr.watch();
        yield* pr.step();
        yield* pr.endTurns;
        // What the wait saw is told by now, and the fresh watch took it as its start.
        const before = (yield* pr.runs).length;
        assert.equal(before, from === "fresh" ? 0 : 1);
        const at = yield* DateTime.now;
        for (const change of [
          () => {},
          () => {
            host.detail = { ...host.detail, checks: checks("pending", "failure") };
          },
          () => {
            host.detail = { ...host.detail, checks: checks("success", "failure") };
          },
          () => {
            host.detail = { ...host.detail, checks: checks("success") };
          },
          () => {
            host.detail = { ...host.detail, mergeability: "mergeable" };
          },
          () => {
            host.detail = { ...host.detail, mergeability: "conflicting" };
          },
          () => {
            host.comments = [reviewOf("reviewer", "COMMENTED", at, "One more thing.")];
          },
          () => {
            host.detail = {
              headSha: "bbbbbbbbbb",
              checks: checks("failure"),
              mergeability: "mergeable",
            };
          },
          () => {
            host.detail = { ...host.detail, checks: checks("success") };
          },
        ]) {
          yield* pr.step(change);
          yield* pr.endTurns;
        }
        return (yield* pr.runs).slice(before).map(({ text }) => text);
      });
      const fresh = yield* later("fresh");
      assert.isAbove(fresh.length, 3);
      assert.deepEqual(yield* later("a wait"), fresh);
    }),
  );

  it.effect.each(["an ordinary watch", "another wait"] as const)(
    "misses no comment made between a wait's last read and %s that replaces it",
    (next) =>
      Effect.gen(function* () {
        const pr = yield* watchedHost(`gap-${next.replaceAll(" ", "-")}`);
        const { host } = pr;
        host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
        yield* pr.watch({ anyOf: ["checks-passed"] });
        yield* pr.step();
        yield* TestClock.adjust("20 seconds");
        const comment = reviewOf("reviewer", "COMMENTED", yield* DateTime.now, "Hold on.");
        yield* TestClock.adjust("20 seconds");
        yield* pr.watch(next === "another wait" ? { anyOf: ["check-failed"] } : undefined);
        yield* pr.step(() => {
          host.comments = [comment];
          host.detail = { ...host.detail, checks: [requiredCheck("build", "failure")] };
        });
        const wakes = yield* pr.runs;
        assert.lengthOf(wakes, 1);
        assert.include(wakes[0]!.text, '  - reviewer: "Hold on."');
      }),
  );

  // Such a host shows each new review on one read only, so the watch itself must remember it.
  it.effect.each(["replaced", "unwatched", "cut by a restart"] as const)(
    "fires for a change request that a wait on a host with a partial list saw, once it is %s",
    (how) =>
      Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const pr = yield* watchedHost(`partial-${how.replaceAll(" ", "-")}`);
        const { host } = pr;
        host.cutShort = true;
        host.detail = { reviewDecision: null, checks: [requiredCheck("build", "pending")] };
        // An earlier watch, so the wait knows what the agent was told before it.
        yield* pr.watch();
        yield* pr.step();
        yield* pr.watch({
          anyOf: [how === "cut by a restart" ? "changes-requested" : "checks-passed"],
        });
        yield* pr.step();
        const refused = reviewOf("reviewer", "CHANGES_REQUESTED", yield* DateTime.now, "Split it.");
        yield* pr.step(() => {
          host.comments = [refused];
        });
        if (how === "cut by a restart") {
          assert.equal((yield* pr.runs)[0]?.status, "starting");
          yield* TestClock.adjust("1 second");
          yield* recovery.reconcile("startup");
          yield* pr.restart;
        } else {
          assert.deepEqual(yield* pr.runs, []);
          if (how === "unwatched") yield* pr.unwatch;
          yield* TestClock.adjust("1 second");
          yield* pr.watch({ anyOf: ["changes-requested"] });
        }
        yield* pr.step();
        const wakes = (yield* pr.runs).filter(({ status }) => status !== "cancelled");
        assert.lengthOf(wakes, 1);
        assert.include(wakes[0]!.text, "- Changes were requested");
        assert.include(wakes[0]!.text, '  - reviewer: "Split it."');
      }),
  );

  it.effect("counts an approval while a bot keeps editing its review during a paged read", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("edited-mid-scan");
      const { host } = pr;
      const posted = yield* DateTime.now;
      host.detail = { reviewDecision: null, checks: [requiredCheck("build", "success")] };
      host.laterPage = [];
      yield* pr.watch({ anyOf: ["checks-passed-and-approved"] });
      const approved = reviewOf("reviewer", "APPROVED", yield* DateTime.now);
      for (let sweep = 0; sweep < 6; sweep++) {
        // The edit is always newer than the scan that reads it.
        const editedAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 5 }));
        yield* pr.step(() => {
          host.comments = [
            { ...reviewOf("status-bot", "COMMENTED", posted, "Checking."), editedAt },
          ];
          host.laterPage = [approved];
        });
      }
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]!.text, "- Approved by reviewer.");
    }),
  );

  it.effect("keeps one wake for a wait in the queue, in the place it first took", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("one-place");
      const { host } = pr;
      host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "failure")] };
      yield* pr.work;
      yield* pr.watch({ anyOf: ["check-failed"] });
      yield* pr.step();
      yield* pr.work;
      for (const said of ["First.", "Second.", "Third."]) {
        const comment = reviewOf(`person-${said}`, "COMMENTED", yield* DateTime.now, said);
        yield* pr.step(() => {
          host.comments = [...host.comments, comment];
        });
      }
      const wakes = yield* pr.runs;
      assert.deepEqual(
        wakes.map(({ status }) => status),
        ["queued"],
      );
      for (const said of ["First.", "Second.", "Third."]) assert.include(wakes[0]!.text, said);
      // It starts before the work asked for after it.
      yield* pr.endTurns;
      assert.deepEqual(
        (yield* pr.runs).map(({ status }) => status),
        ["starting"],
      );
      assert.isUndefined((yield* pr.link)?.watch);
    }),
  );

  it.effect.each(["replaced", "unwatched first"] as const)(
    "tells what an ordinary watch had queued before a wait came and went, unless %s",
    (how) =>
      Effect.gen(function* () {
        const pr = yield* watchedHost(`chain-${how.replaceAll(" ", "-")}`);
        const { host } = pr;
        host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
        yield* pr.watch();
        yield* pr.step();
        yield* pr.work;
        const comment = reviewOf("reviewer", "COMMENTED", yield* DateTime.now, "Wait for me.");
        yield* pr.step(() => {
          host.comments = [comment];
        });
        assert.lengthOf(yield* pr.runs, 1);
        yield* pr.watch({ anyOf: ["checks-passed"] });
        yield* TestClock.adjust("1 second");
        // Unwatching drops a queued wake, whatever came after the watch that sent it.
        if (how === "unwatched first") {
          yield* pr.unwatch;
          yield* TestClock.adjust("1 second");
          yield* pr.watch({ anyOf: ["checks-passed"] });
        } else yield* pr.watch();
        yield* pr.step();
        yield* pr.endTurns;
        const wakes = (yield* pr.runs).filter(({ status }) => status !== "cancelled");
        assert.lengthOf(wakes, how === "replaced" ? 1 : 0);
        if (how === "replaced") assert.include(wakes[0]!.text, "Wait for me.");
      }),
  );

  it.effect("does not wake an agent waiting to merge for an approval beside an older refusal", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("older-refusal");
      const { host } = pr;
      const refused = reviewOf("person", "CHANGES_REQUESTED", yield* DateTime.now, "Not yet.");
      host.comments = [refused];
      host.laterPage = [];
      host.detail = { reviewDecision: null, checks: [requiredCheck("build", "pending")] };
      yield* TestClock.adjust("30 minutes");
      yield* pr.watch(undefined, { until: "merged" });
      for (let sweep = 0; sweep < 3; sweep++) yield* pr.step();
      assert.deepEqual(yield* pr.runs, []);
      const approved = reviewOf("review-bot", "APPROVED", yield* DateTime.now);
      for (let sweep = 0; sweep < 3; sweep++) {
        yield* pr.step(() => {
          host.laterPage = [approved];
        });
      }
      assert.deepEqual(yield* pr.runs, []);
    }),
  );

  it.effect("says what is missing once a host that was down answers before the turn starts", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("down-then-up");
      const { host } = pr;
      host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
      const deadline = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 5 }));
      yield* pr.work;
      yield* pr.watch({ anyOf: ["checks-passed"], deadline });
      yield* pr.step();
      host.down = true;
      yield* pr.step(undefined, 6);
      assert.include((yield* pr.runs)[0]!.text, "could not read the pull request");
      host.down = false;
      yield* pr.step();
      yield* pr.endTurns;
      const wakes = (yield* pr.runs).filter(({ status }) => status !== "cancelled");
      assert.lengthOf(wakes, 1);
      assert.notInclude(wakes[0]!.text, "could not read the pull request");
      assert.include(wakes[0]!.text, "- Still running, of 1 required checks:");
    }),
  );

  it.effect("logs that a condition ended a watch met before the server restarted", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("ended-log");
      const reasons: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        const [title, fields] = Array.isArray(message) ? message : [message];
        if (title === "pull request watch ended") reasons.push(fields.reason);
      });
      pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "failure")] };
      yield* pr.work;
      yield* pr.watch({ anyOf: ["check-failed"] });
      yield* pr.step();
      yield* pr.restart;
      yield* pr.step();
      yield* pr.endTurns;
      yield* pr.step().pipe(Effect.provide(Logger.layer([logger])));
      assert.deepEqual(reasons, ["condition"]);
    }),
  );

  it.effect("still tells the news queued by the watch that a condition replaces", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("queued-then-condition");
      const { host } = pr;
      host.detail = { checks: [requiredCheck("build", "pending")] };
      yield* pr.watch();
      yield* pr.step();
      yield* pr.work;
      const comment = reviewOf("reviewer", "COMMENTED", yield* DateTime.now, "Don't merge yet.");
      yield* pr.step(() => {
        host.comments = [comment];
      });
      // Still in the turn that has not seen the comment, the agent sets a condition.
      yield* pr.watch({ anyOf: ["checks-passed"] });
      yield* pr.step();
      yield* pr.endTurns;
      const wakes = yield* pr.runs;
      assert.deepEqual(
        wakes.map(({ status }) => status),
        ["starting"],
      );
      assert.include(wakes[0]!.text, "Don't merge yet.");
      assert.isDefined((yield* pr.link)?.watch?.condition);
    }),
  );

  it.effect("fires for a change request made in the second the last one was read", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("same-second");
      const { host } = pr;
      host.detail = { checks: [requiredCheck("build", "pending")] };
      yield* pr.watch();
      yield* pr.step();
      const now = yield* DateTime.now;
      yield* pr.step(() => {
        host.comments = [reviewOf("reader", "COMMENTED", now, "First.")];
      });
      yield* pr.endTurns;
      yield* pr.watch({ anyOf: ["changes-requested"] });
      yield* pr.step(() => {
        host.comments = [...host.comments, reviewOf("reviewer", "CHANGES_REQUESTED", now)];
      });
      assert.deepEqual(
        (yield* pr.runs).map(({ notification }) => notification.summary),
        ["#7: new comments", "#7: changes requested, stopped watching"],
      );
    }),
  );

  it.effect("does not judge the commit before a push that followed an ordinary watch", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("push-after-unwatch");
      const { host } = pr;
      host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "failure")] };
      yield* pr.watch();
      yield* pr.step();
      yield* pr.unwatch;
      yield* pr.push;
      yield* TestClock.adjust("2 seconds");
      yield* pr.watch({ anyOf: ["checks-passed", "check-failed"] });
      // The host still answers with the old commit for a moment.
      yield* pr.step(undefined, 0);
      assert.deepEqual(yield* pr.runs, []);
      yield* pr.step(() => {
        host.detail = { headSha: "bbbbbbbbbb", checks: [requiredCheck("build", "success")] };
      });
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 1);
      assert.include(
        wakes[0]!.text,
        "- The 1 required check that has reported passed on bbbbbbb, as of ",
      );
    }),
  );

  it.effect("does not report a merge queue removal once the pull request is queued again", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("queued-again");
      const removedAt = DateTime.formatIso(yield* DateTime.now);
      yield* TestClock.adjust("4 minutes");
      pr.host.detail = {
        checks: [requiredCheck("build", "success")],
        mergeQueueRemoval: { id: "removal", removedAt, reason: "failed_checks" },
        // How a read shows one queued by hand: GitHub has no auto-merge request for it.
        autoMergeEnabled: true,
        mergeQueue: { state: "queued", position: 1 },
      };
      yield* pr.watch({ anyOf: ["left-merge-queue"] });
      yield* pr.step();
      assert.deepEqual(yield* pr.runs, []);
      assert.isDefined((yield* pr.link)?.watch);
    }),
  );

  it.effect("says only what it knows of its reads when a deadline passes after a restart", () =>
    Effect.gen(function* () {
      const pr = yield* watchedHost("deadline-restart");
      pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
      const deadline = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 9 }));
      yield* pr.watch({ anyOf: ["checks-passed"], deadline });
      yield* pr.step();
      yield* pr.step();
      pr.host.down = true;
      yield* pr.restart;
      const startedAt = DateTime.formatIso(yield* DateTime.now).replace(/\.\d+Z$/, "Z");
      yield* pr.step(undefined, 10);
      const wakes = yield* pr.runs;
      assert.lengthOf(wakes, 1);
      assert.include(
        wakes[0]!.text,
        `No read for this watch has worked since T3 Code started, at ${startedAt}. The last commit it saw was aaaaaaa.`,
      );
    }),
  );

  it.effect.each(["restarts", "restarts after Stop"] as const)(
    "waits on when the server %s before the wake's turn began, unless it was stopped",
    (how) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const pr = yield* watchedHost(`cut-${how.replaceAll(" ", "-")}`);
        pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
        yield* pr.watch({ anyOf: ["check-failed"] });
        yield* pr.step();
        const comment = reviewOf("reviewer", "COMMENTED", yield* DateTime.now, "Nice.");
        yield* pr.step(() => {
          pr.host.comments = [comment];
        });
        yield* pr.step(() => {
          pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "failure")] };
        });
        const [cut] = yield* pr.runs;
        assert.equal(cut?.status, "starting");
        assert.isUndefined((yield* pr.link)?.watch);
        if (how === "restarts after Stop") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`${pr.threadId}-stop`),
            threadId: pr.threadId,
            runId: cut!.run.id,
          });
        }
        yield* TestClock.adjust("1 second");
        yield* recovery.reconcile("startup");
        yield* pr.restart;
        yield* pr.step();
        const wakes = yield* pr.runs;
        assert.isUndefined((yield* pr.link)?.watch);
        assert.deepEqual(
          wakes.map(({ status }) => status),
          how === "restarts after Stop" ? ["interrupted"] : ["cancelled", "starting"],
        );
        if (how === "restarts after Stop") return;
        assert.include(wakes[1]!.text, "- A required check failed on aaaaaaa, as of ");
        assert.include(wakes[1]!.text, '  - reviewer: "Nice."');
      }),
  );

  it.effect.each(["idle", "busy"] as const)(
    "shares one message with a watch on another pull request and ends only its own: %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const pr = yield* watchedHost(`shared-${mode}`);
        pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "pending")] };
        yield* pr.watch({ anyOf: ["checks-passed"] });
        yield* pr.watch(undefined, { number: 8 });
        yield* pr.step();
        if (mode === "busy") yield* pr.work;
        yield* pr.step(() => {
          pr.host.detail = { headSha: "aaaaaaaaaa", checks: [requiredCheck("build", "success")] };
        });
        if (mode === "busy") {
          assert.deepEqual(
            (yield* pr.runs).map(({ status }) => status),
            ["queued"],
          );
          yield* pr.endTurns;
        }
        const wakes = yield* pr.runs;
        assert.deepEqual(
          wakes.map(({ status }) => status),
          ["starting"],
        );
        assert.include(wakes[0]!.text, "Your wait on pull request #7");
        assert.include(wakes[0]!.text, "Update on pull request #8");
        const links = (yield* orchestrator.getThreadShell(pr.threadId))?.pullRequests ?? [];
        assert.deepEqual(
          links.map(({ number, watch }) => [number, watch !== undefined]),
          [
            [7, false],
            [8, true],
          ],
        );
      }),
  );

  it.effect.each(["open", "merged", "closed", "closed notice", "reopened"] as const)(
    "revalidates a pull-request wake before idle dispatch: %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key, watch, snapshotSyncedAt } = yield* createWatchedThread(
          `idle-${mode}`,
          mode === "reopened",
        );
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`${threadId}-snapshot`),
          threadId,
          ...key,
          snapshot: {
            state: mode === "closed notice" || mode === "reopened" ? "closed" : mode,
            title: "Watched pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: snapshotSyncedAt,
          },
          stack: null,
        });
        const wakeMessageId = MessageId.make(`${threadId}-wake`);
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-wake`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: mode === "closed notice" ? null : { ...watch, headSha: "abc123", wakes: 1 },
          wake: {
            messageId: wakeMessageId,
            text: mode === "closed notice" ? "Closed, stopped watching" : "Checks failed",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary:
                mode === "closed notice" ? "#7: closed, stopped watching" : "#7: checks failed",
            },
          },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const deliverable = mode === "open" || mode === "closed notice" || mode === "reopened";
        assert.deepEqual(
          after.runs.map((run) => [run.userMessageId, run.status]),
          deliverable ? [[wakeMessageId, "starting"]] : [],
        );
        assert.deepEqual(
          after.messages.map((message) => message.id),
          deliverable ? [wakeMessageId] : [],
        );
      }),
  );
});
