import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import type {
  WatchReviewInput,
  WatchReviewResult,
} from "@t3tools/provider-core/server/textGeneration";
import { createModelSelection } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as CommandWatchService from "../commandWatches/CommandWatchService.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as WatchReviewService from "./WatchReviewService.ts";

const threadId = ThreadId.make("thread:watch-review");
const reviewModel = createModelSelection(
  ProviderInstanceId.make("claudeAgent"),
  "claude-sonnet-5-5",
);

type Wake = Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>;

interface World {
  thread: OrchestrationV2ThreadShell | null;
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  pullRequestThreads: ReadonlyArray<ProjectionStore.ProjectionThreadPullRequests>;
  reviewer: (input: WatchReviewInput) => Effect.Effect<WatchReviewResult, TextGenerationError>;
  readonly reviews: Array<WatchReviewInput>;
  readonly wakes: Array<Wake>;
}

interface Services {
  readonly watches: CommandWatchService.CommandWatchService["Service"];
  readonly reviews: WatchReviewService.WatchReviewService["Service"];
}

const message = (
  id: string,
  role: "user" | "assistant",
  text: string,
  createdBy: "user" | "agent",
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  role,
  text,
  attachments: [],
  streaming: false,
  createdAt: DateTime.makeUnsafe(0),
  updatedAt: DateTime.makeUnsafe(0),
  createdBy,
  creationSource: createdBy === "user" ? "web" : "server",
});

// Real SQLite, a real shell and the real command watch service. The orchestrator, the
// projections it reads threads from and the model are replaced by records of what they were
// asked.
const withReviews = <A, E>(
  body: (
    input: Services & {
      readonly world: World;
      // The test settings layer can fail to load.
      readonly restart: Effect.Effect<Services, ServerSettingsError>;
    },
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-review-" });
    const world: World = {
      thread: { ...liveThreadShell(threadId), title: "Ship the deploy", worktreePath: dir },
      messages: [],
      pullRequestThreads: [],
      reviewer: () => Effect.succeed({ verdict: "ok", reason: "It watches the deploy." }),
      reviews: [],
      wakes: [],
    };
    const dependencies = Layer.mergeAll(
      ProcessRunner.layer,
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadShell: (id) => Effect.succeed(id === threadId ? world.thread : null),
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type === "message.dispatch") world.wakes.push(command);
            return { sequence: world.wakes.length, storedEvents: [] };
          }),
      }),
      Layer.mock(ProjectService.ProjectService)({ getShell: () => Effect.succeedNone }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadsWithPullRequests: () => Effect.succeed(world.pullRequestThreads),
        getThreadRecords: (_id, _fields, filter) =>
          Effect.succeed({
            ...idleThreadProjection(world.thread!),
            messages: world.messages.filter(
              (candidate) => filter?.messageRoles?.includes(candidate.role) ?? true,
            ),
          }),
      }),
      Layer.mock(TextGeneration.TextGeneration)({
        reviewWatch: (input) =>
          Effect.suspend(() => {
            world.reviews.push(input);
            return world.reviewer(input);
          }),
      }),
      ServerSettings.layerTest({ watchReviewModelSelection: reviewModel }),
    );
    const build = Effect.gen(function* () {
      const watches = yield* CommandWatchService.make;
      const reviews = yield* WatchReviewService.make.pipe(
        Effect.provideService(CommandWatchService.CommandWatchService, watches),
      );
      return { watches, reviews };
    }).pipe(Effect.provide(dependencies));
    const context = yield* Effect.context<Effect.Services<typeof build>>();
    const restart = build.pipe(Effect.provideContext(context));
    const services = yield* restart;
    return yield* body({ ...services, world, restart });
  }).pipe(
    Effect.scoped,
    // Keeps the server loops parked so each test decides when reviews run.
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(
      SqlitePersistence.layerMemory.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const reviewWakes = (world: World) =>
  world.wakes.filter((wake) => wake.messageId.startsWith("message:watch-review:"));

it.effect(
  "reviews a watch once 30 minutes after it starts, with its output and what the thread waits for",
  () =>
    withReviews(({ watches, reviews, world }) =>
      Effect.gen(function* () {
        world.messages = [
          message("m1", "user", "Tell me when the prod deploy finishes", "user"),
          message("m2", "assistant", "Watching the deploy status.", "agent"),
          message("m3", "user", 'Watch "deploy" has new output', "agent"),
        ];
        yield* watches.watch({ threadId, label: "deploy", command: "echo deploy: running" });
        yield* watches.checkDue;

        yield* TestClock.adjust("29 minutes");
        yield* reviews.reviewDue;
        expect(world.reviews).toHaveLength(0);

        yield* TestClock.adjust("2 minutes");
        yield* reviews.reviewDue;
        expect(world.reviews).toHaveLength(1);
        expect(world.reviews[0]).toMatchObject({
          watch: {
            kind: "command",
            label: "deploy",
            command: "echo deploy: running",
            lastOutput: "deploy: running",
          },
          threadTitle: "Ship the deploy",
          latestUserMessage: "Tell me when the prod deploy finishes",
          latestReply: "Watching the deploy status.",
          previousWarning: null,
          modelSelection: reviewModel,
        });
        expect(reviewWakes(world)).toHaveLength(0);

        yield* TestClock.adjust("10 minutes");
        yield* reviews.reviewDue;
        expect(world.reviews).toHaveLength(1);
      }),
    ),
);

it.effect(
  "wakes the thread with the reason each time a review judges the watch wrong, until it changes",
  () =>
    withReviews(({ watches, reviews, world }) =>
      Effect.gen(function* () {
        world.reviewer = () =>
          Effect.succeed({
            verdict: "wrong",
            reason: "It polls staging, but the thread waits on the prod deploy",
          });
        yield* watches.watch({ threadId, label: "deploy", command: "true" });
        yield* TestClock.adjust("31 minutes");
        yield* reviews.reviewDue;
        const [wake] = reviewWakes(world);
        expect(wake?.text).toContain(
          'your watch "deploy" may not be watching the right thing: It polls staging, but the thread waits on the prod deploy. If so, replace it with watch_command',
        );
        expect(wake?.text).toContain("unwatch_command");
        expect(wake?.notification).toMatchObject({ source: { kind: "monitor" } });
        expect(wake?.dispatchMode).toEqual({ type: "queue_after_active" });

        yield* TestClock.adjust("30 minutes");
        yield* reviews.reviewDue;
        expect(world.reviews[1]?.previousWarning).toBe(
          "It polls staging, but the thread waits on the prod deploy",
        );
        expect(reviewWakes(world)).toHaveLength(2);

        // A new command is a new watch: it gets its own 30 minutes and no earlier warning.
        yield* TestClock.adjust("1 minute");
        yield* watches.watch({ threadId, label: "deploy", command: "echo prod" });
        yield* TestClock.adjust("29 minutes");
        yield* reviews.reviewDue;
        expect(world.reviews).toHaveLength(2);
        yield* TestClock.adjust("1 minute");
        yield* reviews.reviewDue;
        expect(world.reviews).toHaveLength(3);
        expect(world.reviews[2]?.previousWarning).toBeNull();
      }),
    ),
);

it.effect("does not review a watch again right after a server restart", () =>
  withReviews(({ watches, reviews, world, restart }) =>
    Effect.gen(function* () {
      yield* watches.watch({ threadId, label: "deploy", command: "true" });
      yield* TestClock.adjust("31 minutes");
      yield* reviews.reviewDue;
      expect(world.reviews).toHaveLength(1);

      const afterRestart = yield* restart;
      yield* afterRestart.reviews.reviewDue;
      yield* TestClock.adjust("29 minutes");
      yield* afterRestart.reviews.reviewDue;
      expect(world.reviews).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      yield* afterRestart.reviews.reviewDue;
      expect(world.reviews).toHaveLength(2);
    }),
  ),
);

it.effect("a model call that hangs or fails wakes nothing and waits for the next review", () =>
  withReviews(({ watches, reviews, world }) =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      world.reviewer = () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never));
      yield* watches.watch({ threadId, label: "deploy", command: "true" });
      yield* TestClock.adjust("31 minutes");
      const sweep = yield* reviews.reviewDue.pipe(Effect.forkScoped);
      yield* Deferred.await(asked);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(sweep);
      expect(reviewWakes(world)).toHaveLength(0);

      world.reviewer = () =>
        Effect.fail(new TextGenerationError({ operation: "reviewWatch", detail: "Rate limited" }));
      yield* TestClock.adjust("1 minute");
      yield* reviews.reviewDue;
      expect(world.reviews).toHaveLength(1);
      yield* TestClock.adjust("29 minutes");
      yield* reviews.reviewDue;
      expect(world.reviews).toHaveLength(2);
      expect(reviewWakes(world)).toHaveLength(0);

      world.reviewer = () => Effect.succeed({ verdict: "wrong", reason: "It polls staging." });
      yield* TestClock.adjust("30 minutes");
      yield* reviews.reviewDue;
      expect(world.reviews).toHaveLength(3);
      expect(reviewWakes(world)).toHaveLength(1);
    }),
  ),
);

it.effect("reviews a pull request watch and names the pull request when it looks wrong", () =>
  withReviews(({ reviews, world }) =>
    Effect.gen(function* () {
      const link: ThreadPullRequestLink = {
        host: "github.com",
        repository: "acme/web",
        number: 42,
        url: "https://github.com/acme/web/pull/42",
        source: "agent",
        linkedAt: "1970-01-01T00:00:00.000Z",
        snapshot: {
          state: "open",
          title: "Move billing to the new API",
          headBranch: "billing-api",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "1970-01-01T00:00:00.000Z",
          checksState: "pending",
        },
        stack: null,
        watch: {
          startedAt: "1970-01-01T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "1970-01-01T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      };
      const thread = world.thread!;
      const watching = (watched: ThreadPullRequestLink) => [
        {
          id: thread.id,
          projectId: thread.projectId,
          lineage: thread.lineage,
          settledOverride: null,
          settledAt: null,
          pullRequests: [watched],
        },
      ];
      world.pullRequestThreads = watching(link);
      world.reviewer = () =>
        Effect.succeed({ verdict: "wrong", reason: "The thread waits on #43, the follow-up." });
      yield* TestClock.adjust("31 minutes");
      yield* reviews.reviewDue;
      expect(world.reviews[0]?.watch).toMatchObject({
        kind: "pullRequest",
        repository: "acme/web",
        number: 42,
        state: "open, checks pending",
      });
      const [wake] = reviewWakes(world);
      expect(wake?.text).toContain(
        "your watch on pull request #42 (https://github.com/acme/web/pull/42) may not be watching the right thing: The thread waits on #43, the follow-up.",
      );
      expect(wake?.text).toContain("unwatch_pull_request");

      // Watching it again starts a new watch, reviewed 30 minutes after it starts.
      world.pullRequestThreads = watching({
        ...link,
        watch: { ...link.watch!, startedAt: "1970-01-01T00:31:00.000Z" },
      });
      yield* TestClock.adjust("29 minutes");
      yield* reviews.reviewDue;
      expect(world.reviews).toHaveLength(1);
      yield* TestClock.adjust("2 minutes");
      yield* reviews.reviewDue;
      expect(world.reviews).toHaveLength(2);
      expect(world.reviews[1]?.previousWarning).toBeNull();

      // A watch with a condition owes its agent one wake, so a review never adds another.
      world.pullRequestThreads = watching({
        ...link,
        watch: {
          ...link.watch!,
          startedAt: "1970-01-01T01:02:00.000Z",
          condition: { anyOf: ["checks-passed"] },
        },
      });
      yield* TestClock.adjust("40 minutes");
      yield* reviews.reviewDue;
      expect(world.reviews).toHaveLength(2);
    }),
  ),
);
