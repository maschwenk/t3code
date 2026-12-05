import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import {
  openCodeForkContinuationSessionId,
  openCodeForkMessages,
  openCodeForkSchema,
  openCodeForkSessions,
  openCodeForkSourceAssistantId,
  openCodeForkSourceSessionId,
} from "./usage.fixture.ts";
import { openCodeUsageReader, readOpenCodeUsage } from "./usage.ts";

const readerWorkers = vi.hoisted(() => ({ started: 0, enabled: false }));

// Statement spies only see the main thread, so reader workers fail to start unless a test enables them.
vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class ReaderWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(
        ...((readerWorkers.enabled
          ? args
          : [
              "throw new Error('reader workers disabled');",
              { eval: true },
            ]) as ConstructorParameters<typeof actual.Worker>),
      );
      readerWorkers.started++;
    }
  }
  return { ...actual, Worker: ReaderWorker };
});

const openDatabase = (filename: string) =>
  Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );

const recordedForkDatabase = Effect.fn(function* (
  sessions: ReadonlyArray<{
    readonly id: string;
    readonly project_id: string;
    readonly fork_session_id: string | null;
    readonly fork_boundary: string | null;
    readonly slug: string;
    readonly directory: string;
    readonly version: string;
    readonly time_created: number;
    readonly time_updated: number;
  }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-fork-test-" });
  const db = yield* openDatabase(path.join(dir, "opencode.db"));
  for (const statement of openCodeForkSchema) yield* db.unsafe(statement);
  for (const session of sessions) {
    yield* db.unsafe(
      "INSERT INTO session_v2 (id, project_id, fork_session_id, fork_boundary, slug, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        session.id,
        session.project_id,
        session.fork_session_id,
        session.fork_boundary,
        session.slug,
        session.directory,
        session.version,
        session.time_created,
        session.time_updated,
      ],
    );
  }
  for (const message of openCodeForkMessages) {
    yield* db.unsafe(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        message.id,
        message.session_id,
        message.type,
        message.seq,
        message.time_created,
        message.time_updated,
        message.data,
      ],
    );
  }
  return { dir, db };
});

describe("readOpenCodeUsage", () => {
  it.effect("counts migrated OpenCode messages once and sees subsequent WAL writes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
      yield* db.unsafe("CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)");
      const message = {
        id: "msg-1",
        sessionID: "session-1",
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        time: { created: 1780000000000 },
        cost: 0.25,
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } },
      };
      const insert = (id: string, sessionId: string, data: string) =>
        db.unsafe("INSERT INTO message VALUES (?, ?, ?)", [id, sessionId, data]);
      yield* insert(message.id, message.sessionID, JSON.stringify(message));
      const legacy = path.join(dir, "storage", "message", message.sessionID);
      yield* fileSystem.makeDirectory(legacy, { recursive: true });
      yield* fileSystem.writeFileString(path.join(legacy, "msg-1.json"), JSON.stringify(message));
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          readerWorkers.enabled = true;
          readerWorkers.started = 0;
        }),
        () => Effect.sync(() => (readerWorkers.enabled = false)),
      );
      let mainThreadBodyReads = 0;
      const originalAll = NodeSqlite.StatementSync.prototype.all;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
            this: NodeSqlite.StatementSync,
            ...params
          ) {
            if (this.sourceSQL.includes("data ->")) mainThreadBodyReads++;
            return originalAll.apply(this, params);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const first = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(first.error);
      const records = first.files.flatMap((file) => file.records);
      assert.strictEqual(records.length, 1);
      assert.deepStrictEqual(records[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 25,
        reasoningTokens: 5,
      });
      assert.strictEqual(records[0]?.reportedCostUsd, 0.25);
      yield* insert(
        "msg-2",
        message.sessionID,
        JSON.stringify({ ...message, id: "msg-2", time: { created: 1780000001000 } }),
      );
      const next = yield* readOpenCodeUsage(dir, 1780000001000);
      assert.isFalse(next.error);
      assert.deepStrictEqual(
        next.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-2"],
      );
      assert.isAbove(Number((yield* fileSystem.stat(path.join(dir, "opencode.db-wal"))).size), 0);
      // A large database must not be read on the server's event loop.
      assert.isAbove(readerWorkers.started, 0);
      assert.strictEqual(mainThreadBodyReads, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts an OpenCode reply once across the sessions forked from it", () =>
    Effect.gen(function* () {
      const { dir, db } = yield* recordedForkDatabase(openCodeForkSessions);
      // A reply sent after the second fork is a new provider request.
      yield* db.unsafe(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          "msg_continuationassistant00001",
          openCodeForkContinuationSessionId,
          "assistant",
          8,
          1792620090000,
          1792620090500,
          JSON.stringify({
            time: { created: 1792620090000, completed: 1792620090500 },
            agent: "build",
            model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
            content: [{ type: "text", text: "continued" }],
            finish: "stop",
            cost: 0.02,
            tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 1500, write: 0 } },
          }),
        ],
      );

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.dedupeKey, record.sessionId]),
        [
          [`opencode:${openCodeForkSourceAssistantId}`, openCodeForkSourceSessionId],
          ["opencode:msg_continuationassistant00001", openCodeForkContinuationSessionId],
        ],
      );
      assert.deepStrictEqual(records[0]?.totals, {
        uncachedInputTokens: 1000,
        cachedInputTokens: 300,
        cacheCreationTokens: 0,
        outputTokens: 200,
        reasoningTokens: 0,
      });
      assert.strictEqual(records[0]?.reportedCostUsd, 0.01);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts OpenCode 2 compaction requests alongside assistant replies", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const model = { id: "big-pickle", providerID: "opencode" };
      const insert = (seq: number, id: string, type: string, data: object) =>
        db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
          id,
          "session-1",
          type,
          seq,
          created + seq,
          JSON.stringify({ time: { created: created + seq }, ...data }),
        ]);
      yield* insert(1, "user-1", "user", { text: "hello" });
      yield* insert(2, "assistant-1", "assistant", {
        agent: "build",
        model,
        content: [],
        cost: 0.02,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(3, "compaction-1", "compaction", {
        status: "completed",
        reason: "auto",
        model,
        summary: "Summary",
        recent: "",
        cost: 0.5,
        tokens: { input: 40_000, output: 1_500, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(4, "compaction-2", "compaction", {
        status: "running",
        reason: "manual",
        summary: "",
        recent: "",
      });

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.dedupeKey, record.model, record.reportedCostUsd]),
        [
          ["opencode:assistant-1", "big-pickle", 0.02],
          ["opencode:compaction-1", "big-pickle", 0.5],
        ],
      );
      assert.deepStrictEqual(records[1]?.totals, {
        uncachedInputTokens: 40_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_500,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
import * as NodeSqlite from "node:sqlite";

describe("openCodeUsageReader", () => {
  it.effect("scans canonical instance roots once, including XDG and home defaults", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-instances-test-" });
      const home = yield* fileSystem.realPath(temp);
      const defaultRoot = path.join(home, ".local", "share", "opencode");
      const instanceRoot = path.join(home, "instance");
      const dataHome = path.join(home, "xdg");
      const xdgRoot = path.join(dataHome, "opencode");
      const alias = path.join(home, "default-alias");
      for (const root of [defaultRoot, instanceRoot, xdgRoot]) {
        yield* fileSystem.makeDirectory(root, { recursive: true });
      }
      yield* fileSystem.symlink(defaultRoot, alias);
      const instances = [
        { id: "opencode", environment: {}, configured: false },
        {
          id: "opencode-list",
          environment: { OPENCODE_DATA_DIR: ` ${instanceRoot}, ${alias}, ${defaultRoot}, , ` },
          configured: true,
        },
        {
          id: "opencode-xdg",
          environment: { XDG_DATA_HOME: dataHome },
          configured: true,
        },
      ];
      if (openCodeUsageReader.kind !== "scan") throw new Error("Expected an OpenCode scan reader");
      const sources = yield* openCodeUsageReader
        .scan({
          instances: instances.map(({ id, environment, configured }) => ({
            instanceId: ProviderInstanceId.make(id),
            config: undefined,
            environment,
            configured,
          })),
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: 0,
          retentionCutoffMs: 0,
          awaitRefresh: true,
        })
        .pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      assert.deepStrictEqual(
        sources.map((source) => source.dir).sort(),
        [defaultRoot, instanceRoot, xdgRoot].sort(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
