// oxlint-disable effecttsgo/node-builtin-import -- Tests host-side installer helpers that have no Effect runtime, using real processes.
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

import {
  classifyAppBinaryProcess,
  DEFAULT_GRACE_MS,
  isInstalledServerRunning,
  parseGrace,
  pgrepMatches,
  readRestartThreads,
  readResumeOutcome,
  readResumeSettings,
  readWorkingTurns,
  runPgrep,
  summarizeOutcomes,
} from "./fork-install-restarts.ts";

const NOW = Date.parse("2026-11-17T12:00:00.000Z");

// The columns these helpers read, as the server's migrations define them.
const makeDb = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL,
      requested_at TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL,
      updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_effect_outbox (
      effect_id TEXT PRIMARY KEY, status TEXT NOT NULL, last_error TEXT
    );
    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, kind TEXT NOT NULL,
      status TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, type TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  db.prepare(`INSERT INTO projection_projects VALUES (?, ?), (?, ?)`).run(
    "app",
    "t3code",
    "quiet",
    "notes",
  );
  return db;
};

const addThread = (
  db: NodeSqlite.DatabaseSync,
  id: string,
  options: {
    readonly project?: string;
    readonly runStatus?: string;
    readonly archived?: boolean;
    readonly payload?: Record<string, unknown>;
  } = {},
) => {
  db.prepare(`INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL, ?)`).run(
    id,
    options.project ?? "app",
    `Thread ${id}`,
    options.archived ? "2026-11-16T00:00:00.000Z" : null,
    JSON.stringify(options.payload ?? {}),
  );
  db.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, '{}')`).run(
    `run:${id}`,
    id,
    options.runStatus ?? "running",
    "2026-11-17T11:00:00.000Z",
  );
};

describe("parseGrace", () => {
  it("reads minutes, durations and forever", () => {
    assert.strictEqual(parseGrace(undefined), DEFAULT_GRACE_MS);
    assert.strictEqual(parseGrace("0"), 0);
    assert.strictEqual(parseGrace("20"), 20 * 60_000);
    assert.strictEqual(parseGrace("90s"), 90_000);
    assert.strictEqual(parseGrace("1.5h"), 90 * 60_000);
    assert.isNull(parseGrace("forever"));
    assert.throws(() => parseGrace("soon"), /--grace/);
  });
});

describe("classifyAppBinaryProcess", () => {
  const app = "/Applications/T3 Code (Fork).app";
  const tools = "/Users/max/.t3/tools";
  const binary = `${app}/Contents/MacOS/T3 Code (Fork)`;
  const classify = (command: string) => classifyAppBinaryProcess(command, app, tools);

  it("tells the app from the tool daemons that outlive it on its binary", () => {
    assert.strictEqual(classify(binary), "app");
    assert.strictEqual(
      classify(
        `${binary} --require ${app}/Contents/Resources/app.asar/apps/desktop/dist-electron/compileCache.cjs ${app}/Contents/Resources/app.asar/apps/server/dist/bin.mjs --bootstrap-fd 3`,
      ),
      "app",
    );
    // The detached agent-device daemon that kept a Nov 24 install from replacing the app.
    assert.strictEqual(
      classify(
        `${binary} ${tools}/agent-device/0.21.36/node_modules/agent-device/dist/src/internal/daemon.js`,
      ),
      "tool",
    );
    assert.strictEqual(
      classify(
        `${binary} ${tools}/expo-device-hub/0.22.1/node_modules/expo-device-hub/dist/server/cli.mjs`,
      ),
      "tool",
    );
    assert.strictEqual(classify(`/usr/bin/lldb ${binary}`), null);
    assert.strictEqual(classify("/usr/bin/node scripts/install-fork-desktop.ts"), null);
  });
});

describe("pgrepMatches", () => {
  // A Dec 2 install read one failed check as "the app quit", stopped waiting and cut six
  // working turns.
  it("treats a failed process check as unknown, not as the app having quit", () => {
    assert.deepStrictEqual(pgrepMatches(0, "12 /Applications/a\n34 /Applications/b\n"), [
      "12 /Applications/a",
      "34 /Applications/b",
    ]);
    assert.deepStrictEqual(pgrepMatches(1, ""), []);
    assert.isNull(pgrepMatches(3, ""));
    assert.isNull(pgrepMatches(null, ""));
  });
});

describe("runPgrep", () => {
  // On Dec 4 a waiting install died on "illegal byte sequence" because some process had a
  // command line that was not valid UTF-8.
  it.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
    "finds processes while another process has a command line that is not UTF-8",
    () => {
      const marker = `fork-install-pgrep-${NodeCrypto.randomUUID()}`;
      // The outer shell builds the 0xff byte, which a JS string argument can't carry.
      const bad = NodeChildProcess.spawn(
        "/bin/sh",
        ["-c", `exec /bin/sh -c 'sleep 30; :' "$(printf '${marker}\\377')"`],
        { stdio: "ignore" },
      );
      try {
        const utf8Pgrep = () =>
          NodeChildProcess.spawnSync("pgrep", ["-f", marker], {
            env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
          }).status;
        let utf8Status = utf8Pgrep();
        for (let i = 0; i < 40 && utf8Status !== 3; i++) {
          NodeChildProcess.spawnSync("sleep", ["0.05"]);
          utf8Status = utf8Pgrep();
        }
        assert.strictEqual(utf8Status, 3, "a UTF-8 pgrep should fail on the bad command line");

        const result = runPgrep(marker);
        assert.strictEqual(result.status, 0, result.failure);
        assert.deepStrictEqual(
          pgrepMatches(result.status, result.stdout)?.map((line) => Number(line.split(" ")[0])),
          [bad.pid],
        );
      } finally {
        bad.kill("SIGKILL");
      }
    },
  );
});

describe("restart threads", () => {
  it("lets an idle install proceed while a queued message is on hold, then waits when it is released", () => {
    const db = makeDb();
    addThread(db, "follow-up", { runStatus: "queued" });
    const setQueue = db.prepare(
      `UPDATE orchestration_v2_projection_runs SET payload_json = ? WHERE run_id = 'run:follow-up'`,
    );
    const restartIds = () =>
      readRestartThreads(db, readResumeSettings({}), NOW).map((thread) => thread.runId);

    assert.deepStrictEqual(readWorkingTurns(db), ["Thread follow-up"]);
    setQueue.run('{"queueHeld":true}');
    assert.deepStrictEqual(readWorkingTurns(db), []);
    assert.deepStrictEqual(restartIds(), []);

    db.exec(`INSERT INTO orchestration_v2_projection_runs
             VALUES ('current', 'follow-up', 'running', '2026-11-17T10:00:00.000Z', '{}')`);
    assert.deepStrictEqual(readWorkingTurns(db), ["Thread follow-up"]);
    assert.deepStrictEqual(restartIds(), ["current"]);

    db.exec(
      `UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'current'`,
    );
    setQueue.run('{"queueHeld":false}');
    assert.deepStrictEqual(readWorkingTurns(db), ["Thread follow-up"]);
    assert.deepStrictEqual(restartIds(), ["run:follow-up"]);
    db.close();
  });

  it("records cut turns, turns waiting on the user, and why a turn will not be continued", () => {
    const db = makeDb();
    addThread(db, "plain");
    addThread(db, "waiting", { runStatus: "waiting" });
    addThread(db, "snoozed", { payload: { snoozedUntil: "2026-11-17T13:00:00.000Z" } });
    addThread(db, "snooze-over", { payload: { snoozedUntil: "2026-11-17T10:00:00.000Z" } });
    addThread(db, "settled", { payload: { settledOverride: "settled" } });
    addThread(db, "archived", { archived: true });
    addThread(db, "off", { project: "quiet" });
    addThread(db, "child", { payload: { lineage: { parentThreadId: "plain" } } });
    addThread(db, "done", { runStatus: "completed" });
    // A turn queued behind the running one is the same thread, recorded once by its running turn.
    db.prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, '{}')`).run(
      "run:plain:next",
      "plain",
      "queued",
      "2026-11-17T11:30:00.000Z",
    );
    const message = db.prepare(
      `INSERT INTO orchestration_v2_projection_messages VALUES (?, 'plain', 'user', ?, ?)`,
    );
    message.run(
      "m1",
      "2026-11-17T10:00:00.000Z",
      JSON.stringify({ createdBy: "user", text: "fix the  build\nplease" }),
    );
    // A wake notice is stored with the user role but was not sent by the user.
    message.run(
      "m2",
      "2026-11-17T11:00:00.000Z",
      JSON.stringify({ createdBy: "agent", text: "Background command finished" }),
    );

    const settings = readResumeSettings({
      projectSettingsOverrides: { quiet: { continueThreadsAfterServerUpdate: false } },
    });
    const threads = readRestartThreads(db, settings, NOW);
    const byId = new Map(threads.map((thread) => [thread.threadId, thread]));

    assert.deepStrictEqual(threads.map((thread) => thread.threadId).toSorted(), [
      "archived",
      "child",
      "off",
      "plain",
      "settled",
      "snooze-over",
      "snoozed",
      "waiting",
    ]);
    assert.deepInclude(byId.get("plain"), {
      runId: "run:plain",
      projectTitle: "t3code",
      lastRequest: "fix the build please",
      waitingOnUser: false,
      child: false,
      expectedResume: "yes",
    });
    assert.isTrue(byId.get("waiting")!.waitingOnUser);
    assert.strictEqual(byId.get("snoozed")!.expectedResume, "snoozed");
    assert.strictEqual(byId.get("snooze-over")!.expectedResume, "yes");
    assert.strictEqual(byId.get("settled")!.expectedResume, "settled");
    assert.strictEqual(byId.get("archived")!.expectedResume, "archived");
    assert.strictEqual(byId.get("off")!.expectedResume, "resume off");
    assert.isTrue(byId.get("child")!.child);
  });

  // On Nov 30, seven threads that were only asking a question held an install for its full
  // 15 minutes and were then reported as "not resumed (server declined)".
  it("counts a running turn with an open question, approval or secret request as waiting on the user", () => {
    const db = makeDb();
    const request = db.prepare(
      `INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?, ?)`,
    );
    const addRequest = (threadId: string, kind: string, status: string, capability: string) =>
      request.run(
        `request:${threadId}`,
        threadId,
        kind,
        status,
        JSON.stringify({ responseCapability: { type: capability } }),
      );
    addThread(db, "working");
    addThread(db, "asking");
    addRequest("asking", "user_input", "pending", "live");
    addThread(db, "approving");
    addRequest("approving", "command", "pending", "live");
    addThread(db, "secret");
    db.prepare(`INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?)`).run(
      "item:secret",
      "secret",
      "run:secret",
      "secret_request",
      JSON.stringify({ secretStatus: "pending" }),
    );
    // A question kept by an earlier restart is answered by a new message; the turn may be working.
    addThread(db, "kept-question");
    addRequest("kept-question", "user_input", "pending", "message");
    addThread(db, "tool-call");
    addRequest("tool-call", "dynamic_tool_call", "pending", "live");
    addThread(db, "answered");
    addRequest("answered", "user_input", "resolved", "live");

    const waiting = readRestartThreads(db, readResumeSettings({}), NOW)
      .filter((thread) => thread.waitingOnUser)
      .map((thread) => thread.threadId)
      .toSorted();
    assert.deepStrictEqual(waiting, ["approving", "asking", "secret"]);
    assert.deepStrictEqual([...readWorkingTurns(db)].toSorted(), [
      "Thread answered",
      "Thread kept-question",
      "Thread tool-call",
      "Thread working",
    ]);
  });

  it("follows the global resume setting unless a project overrides it", () => {
    assert.deepStrictEqual(readResumeSettings({}), { global: true, projects: {} });
    assert.deepStrictEqual(
      readResumeSettings({
        continueThreadsAfterServerUpdate: false,
        projectSettingsOverrides: { app: { continueThreadsAfterServerUpdate: true }, other: {} },
      }),
      { global: false, projects: { app: true } },
    );
  });
});

describe("resume outcomes", () => {
  it("reads the server's restart continuation for each cut turn", () => {
    const db = makeDb();
    for (const id of ["resumed", "starting", "failed", "finished", "snoozed", "declined"]) {
      addThread(
        db,
        id,
        id === "snoozed" ? { payload: { snoozedUntil: "2026-11-17T13:00:00.000Z" } } : {},
      );
    }
    const threads = new Map(
      readRestartThreads(db, readResumeSettings({}), NOW).map((thread) => [
        thread.threadId,
        thread,
      ]),
    );
    const effect = db.prepare(`INSERT INTO orchestration_v2_effect_outbox VALUES (?, ?, ?)`);
    effect.run("effect:restart-continuation:run:resumed", "succeeded", null);
    effect.run("effect:restart-continuation:run:starting", "pending", null);
    effect.run("effect:restart-continuation:run:failed", "failed", "provider unavailable");
    const setRun = db.prepare(
      `UPDATE orchestration_v2_projection_runs SET status = ? WHERE run_id = ?`,
    );
    setRun.run("completed", "run:finished");
    setRun.run("cancelled", "run:snoozed");
    setRun.run("cancelled", "run:declined");

    const outcome = (id: string) => readResumeOutcome(db, threads.get(id)!);
    addThread(db, "queued", { runStatus: "queued" });
    const queued = readRestartThreads(db, readResumeSettings({}), NOW).find(
      (thread) => thread.threadId === "queued",
    )!;
    assert.deepStrictEqual(readResumeOutcome(db, queued), { kind: "pending" });
    setRun.run("running", "run:queued");
    assert.deepStrictEqual(readResumeOutcome(db, queued), { kind: "resumed" });
    assert.deepStrictEqual(outcome("resumed"), { kind: "resumed" });
    assert.deepStrictEqual(outcome("starting"), { kind: "pending" });
    assert.deepStrictEqual(outcome("failed"), { kind: "failed", error: "provider unavailable" });
    assert.deepStrictEqual(outcome("finished"), {
      kind: "finished before quit",
      runStatus: "completed",
    });
    assert.deepStrictEqual(outcome("snoozed"), { kind: "not resumed", reason: "snoozed" });
    assert.deepStrictEqual(outcome("declined"), { kind: "not resumed", reason: "server declined" });

    assert.strictEqual(
      summarizeOutcomes(
        ["resumed", "failed", "snoozed", "declined", "finished"].map((id) => outcome(id)),
      ),
      "1 resumed, 1 failed to resume, 2 not resumed (snoozed, server declined), 1 finished before the quit",
    );
  });
});

describe("isInstalledServerRunning", () => {
  const record = (pid: number, serverVersion: string) => JSON.stringify({ pid, serverVersion });
  const alive = new Set([4242]);
  const isAlive = (pid: number) => alive.has(pid);

  it("waits out the previous build's record, even while its pid is still alive", () => {
    assert.isFalse(
      isInstalledServerRunning(record(4242, "0.1.10-fork.a"), "0.1.13-fork.b", isAlive),
    );
  });

  it("does not count a record for the new version whose server has exited", () => {
    assert.isFalse(isInstalledServerRunning(record(7, "0.1.13-fork.b"), "0.1.13-fork.b", isAlive));
  });

  it("is ready once a live server of the new version owns the home", () => {
    assert.isTrue(
      isInstalledServerRunning(record(4242, "0.1.13-fork.b"), "0.1.13-fork.b", isAlive),
    );
  });

  it("treats a missing or half-written record as not started", () => {
    assert.isFalse(isInstalledServerRunning(null, "0.1.13-fork.b", isAlive));
    assert.isFalse(isInstalledServerRunning('{"pid": 42', "0.1.13-fork.b", isAlive));
  });
});
