import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as CommandWatchService from "./CommandWatchService.ts";

const threadId = ThreadId.make("thread:command-watch");

interface World {
  thread: OrchestrationV2ThreadShell | null;
  readonly wakes: Array<Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>>;
}

// Real SQLite, real /bin/sh and a real temp directory; only the orchestrator, which owns threads
// and turns, is replaced by a record of the wakes it was asked to deliver.
const withWatches = <A, E>(
  body: (input: {
    readonly service: CommandWatchService.CommandWatchService["Service"];
    readonly world: World;
    readonly dir: string;
    readonly restart: Effect.Effect<CommandWatchService.CommandWatchService["Service"]>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-command-watch-" });
    const world: World = { thread: { ...liveThreadShell(threadId), worktreePath: dir }, wakes: [] };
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
    );
    const build = CommandWatchService.make.pipe(Effect.provide(dependencies));
    const context = yield* Effect.context<Effect.Services<typeof build>>();
    const restart = build.pipe(Effect.provideContext(context));
    const service = yield* restart;
    return yield* body({ service, world, dir, restart });
  }).pipe(
    Effect.scoped,
    // Keeps the server loop parked so each test decides when checks run.
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(
      SqlitePersistence.layerMemory.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const nextCheck = (service: CommandWatchService.CommandWatchService["Service"], seconds = 60) =>
  TestClock.adjust(`${seconds} seconds`).pipe(Effect.andThen(service.checkDue));

it.effect("wakes the thread for new output, not for the same output again", () =>
  withWatches(({ service, world, dir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(dir, "replies.txt");
      yield* fs.writeFileString(file, "");
      yield* service.watch({ threadId, label: "replies", command: "cat replies.txt" });

      yield* service.checkDue;
      expect(world.wakes).toHaveLength(0);

      yield* fs.writeFileString(file, "1796163506.008629 Autoforge (bot): got it\n");
      yield* nextCheck(service);
      expect(world.wakes).toHaveLength(1);
      expect(world.wakes[0]!.text).toContain("Autoforge (bot): got it");
      expect(world.wakes[0]!.notification?.outcome).toBe("updated");
      expect(world.wakes[0]!.dispatchMode).toEqual({ type: "queue_after_active" });

      yield* nextCheck(service);
      expect(world.wakes).toHaveLength(1);

      yield* fs.writeFileString(
        file,
        "1796163506.008629 Autoforge (bot): got it\n1796163655.160519 Autoforge (bot): done\n",
      );
      yield* nextCheck(service);
      expect(world.wakes).toHaveLength(2);
      expect(world.wakes[1]!.text).toContain("Autoforge (bot): done");
    }),
  ),
);

it.effect("runs the command in the thread's worktree and does not check before it is due", () =>
  withWatches(({ service, world }) =>
    Effect.gen(function* () {
      yield* service.watch({ threadId, label: "where", command: "pwd", everyMs: 120_000 });
      yield* service.checkDue;
      expect(world.wakes).toHaveLength(1);
      expect(world.wakes[0]!.text).toContain(world.thread!.worktreePath!.split("/").at(-1)!);

      yield* service.watch({ threadId, label: "where", command: "echo moved", everyMs: 120_000 });
      yield* service.checkDue;
      expect(world.wakes).toHaveLength(2);
      yield* nextCheck(service, 60);
      expect(world.wakes).toHaveLength(2);
    }),
  ),
);

it.effect(
  "reports three failed checks once, and again only after it recovers and fails again",
  () =>
    withWatches(({ service, world, dir }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(dir, "status.txt");
        yield* service.watch({ threadId, label: "status", command: "cat status.txt" });

        yield* service.checkDue;
        yield* nextCheck(service);
        expect(world.wakes).toHaveLength(0);
        yield* nextCheck(service);
        expect(world.wakes).toHaveLength(1);
        expect(world.wakes[0]!.notification?.outcome).toBe("failed");
        expect(world.wakes[0]!.text).toContain("failed 3 checks in a row");
        expect(world.wakes[0]!.text).toContain("Exited with code 1");
        yield* nextCheck(service);
        yield* nextCheck(service);
        expect(world.wakes).toHaveLength(1);
        expect((yield* service.list(threadId))[0]!.lastError).toContain("Exited with code 1");

        yield* fs.writeFileString(file, "green");
        yield* nextCheck(service);
        expect(world.wakes).toHaveLength(2);
        expect((yield* service.list(threadId))[0]!.lastError).toBeNull();

        yield* fs.remove(file);
        for (let i = 0; i < 3; i++) yield* nextCheck(service);
        expect(world.wakes).toHaveLength(3);
        expect(world.wakes[2]!.notification?.outcome).toBe("failed");
      }),
    ),
);

it.effect("refuses threads without full access, short intervals and an eleventh watch", () =>
  withWatches(({ service, world }) =>
    Effect.gen(function* () {
      const tooFast = yield* service
        .watch({ threadId, label: "fast", command: "true", everyMs: 10_000 })
        .pipe(Effect.flip);
      expect(tooFast.message).toContain("at least 30000");

      for (let i = 0; i < 10; i++)
        yield* service.watch({ threadId, label: `watch ${i}`, command: "true" });
      const eleventh = yield* service
        .watch({ threadId, label: "watch 10", command: "true" })
        .pipe(Effect.flip);
      expect(eleventh.message).toContain("already has 10 watches");
      const replaced = yield* service.watch({ threadId, label: "watch 3", command: "echo again" });
      expect(replaced.replaced).toBe(true);
      expect(yield* service.list(threadId)).toHaveLength(10);

      world.thread = { ...world.thread!, runtimeMode: "auto-accept-edits" };
      const supervised = yield* service
        .watch({ threadId, label: "watch 3", command: "true" })
        .pipe(Effect.flip);
      expect(supervised.message).toContain("full-access");
    }),
  ),
);

it.effect("stops quietly at its end, and when its thread is deleted", () =>
  withWatches(({ service, world }) =>
    Effect.gen(function* () {
      yield* service.watch({
        threadId,
        label: "short",
        command: "true",
        everyMs: 30_000,
        endsAfterMs: 60_000,
      });
      yield* service.watch({ threadId, label: "long", command: "true" });
      yield* nextCheck(service, 61);
      expect((yield* service.list(threadId)).map((watch) => watch.label)).toEqual(["long"]);

      world.thread = { ...world.thread!, deletedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z") };
      yield* nextCheck(service);
      expect(yield* service.list(threadId)).toHaveLength(0);
      expect(world.wakes).toHaveLength(0);
    }),
  ),
);

it.effect("keeps watching after a server restart without repeating the last wake", () =>
  withWatches(({ service, world, restart }) =>
    Effect.gen(function* () {
      yield* service.watch({ threadId, label: "deploy", command: "echo deploy: green" });
      yield* service.checkDue;
      expect(world.wakes).toHaveLength(1);

      const afterRestart = yield* restart;
      yield* nextCheck(afterRestart);
      expect(world.wakes).toHaveLength(1);
      yield* afterRestart.watch({ threadId, label: "deploy", command: "echo deploy: red" });
      yield* afterRestart.checkDue;
      expect(world.wakes).toHaveLength(2);
      expect(world.wakes[1]!.text).toContain("deploy: red");
    }),
  ),
);

it.effect("adds the last-output column to a table made by the first dev build", () =>
  withWatches(({ restart }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE command_watches DROP COLUMN last_output`;

      const upgraded = yield* restart;
      yield* upgraded.watch({ threadId, label: "deploy", command: "echo deploy: green" });
      yield* upgraded.checkDue;
      expect((yield* upgraded.armed).map((watch) => watch.lastOutput)).toEqual(["deploy: green"]);
    }),
  ),
);

it.effect("streams the thread's watches to the app as they start and stop", () =>
  withWatches(({ service }) =>
    Effect.gen(function* () {
      const snapshots = yield* service
        .subscribe(threadId)
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* service.watch({ threadId, label: "replies", command: "true" });
      yield* service.unwatch({ threadId, label: "replies" });
      const labels = (yield* Fiber.join(snapshots)).map((snapshot) =>
        snapshot.watches.map((watch) => watch.label),
      );
      expect(labels).toEqual([[], ["replies"], []]);
    }),
  ),
);
