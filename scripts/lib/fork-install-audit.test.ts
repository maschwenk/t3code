import { assert, describe, it } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";

import { auditRestart, readRestartSnapshot, restartNudge } from "./fork-install-audit.ts";

const QUIT_AT = "2026-12-11T16:11:20.000Z";
const BEFORE = "2026-12-11T16:00:00.000Z";
const AFTER = "2026-12-11T16:13:30.000Z";
const NOW = Date.parse("2026-12-11T16:20:00.000Z");

// The columns these helpers read, as the server's migrations define them.
const makeDb = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, archived_at TEXT, deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL,
      requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, type TEXT NOT NULL,
      status TEXT NOT NULL, payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, kind TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT NOT NULL, thread_id TEXT NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE command_watches (
      watch_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, label TEXT NOT NULL,
      ends_at_ms INTEGER, next_check_at_ms INTEGER
    );
    CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY, title TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT,
      last_run_status TEXT NOT NULL
    );
  `);
  return db;
};

const thread = (db: NodeSqlite.DatabaseSync, id: string, payload: unknown = {}) =>
  db
    .prepare(`INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL, ?)`)
    .run(id, `Thread ${id}`, JSON.stringify(payload));
const run = (
  db: NodeSqlite.DatabaseSync,
  id: string,
  threadId: string,
  status: string,
  options: { requestedAt?: string; completedAt?: string; payload?: unknown } = {},
) =>
  db
    .prepare(`INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?)`)
    .run(
      id,
      threadId,
      status,
      options.requestedAt ?? BEFORE,
      options.completedAt ?? null,
      JSON.stringify(options.payload ?? {}),
    );
const item = (
  db: NodeSqlite.DatabaseSync,
  id: string,
  threadId: string,
  type: string,
  payload: unknown,
) =>
  db
    .prepare(`INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 'running', ?)`)
    .run(id, threadId, type, JSON.stringify(payload));
const note = (db: NodeSqlite.DatabaseSync, threadId: string, sourceRunId: string) =>
  db
    .prepare(`INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?)`)
    .run(`message:restart-continuation:${sourceRunId}`, threadId, AFTER);

/** A thread for each kind of work a restart can stop, as it looked just before the quit. */
const beforeQuit = () => {
  const db = makeDb();
  // Background shell command, plus the question tool that should not count as work.
  thread(db, "shell");
  run(db, "run:shell", "shell", "running");
  item(db, "cmd", "shell", "command_execution", { input: "pnpm test --watch" });
  item(db, "ask", "shell", "dynamic_tool", { toolName: "AskUserQuestion" });
  // Background task on the provider's roster, in a thread that waits on the user.
  thread(db, "waiting");
  run(db, "run:waiting", "waiting", "running");
  db.prepare(`INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)`).run(
    "pt",
    "waiting",
    JSON.stringify({ pendingBackgroundTasks: [{ taskId: "b1", description: "Reload Calendar" }] }),
  );
  db.prepare(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?)`).run(
    "q1",
    "waiting",
    "user_input",
    "pending",
  );
  // Delegated task that runs in its own thread.
  thread(db, "parent");
  thread(db, "child");
  item(db, "turn-item:task", "parent", "subagent", {
    origin: "app_owned",
    subagentId: "node:task",
    childThreadId: "child",
    title: "Lane 1",
  });
  db.prepare(`INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?)`).run(
    "node:task",
    "parent",
    "running",
  );
  // PR watch and a command watch.
  thread(db, "watcher", {
    pullRequests: [
      { url: "https://github.com/o/r/pull/1", watch: { startedAt: "2026-12-11T15:00:00Z" } },
    ],
  });
  db.prepare(`INSERT INTO command_watches VALUES (?, ?, ?, ?, ?)`).run(
    "w1",
    "watcher",
    "Slack thread",
    null,
    NOW + 60_000,
  );
  return db;
};

const audit = (db: NodeSqlite.DatabaseSync, snapshot: ReturnType<typeof readRestartSnapshot>) =>
  auditRestart(db, {
    snapshot,
    quitAt: QUIT_AT,
    cutRuns: [{ runId: "run:shell", runStatus: "running" }],
    nowMs: NOW,
  });

describe("readRestartSnapshot", () => {
  it("records each kind of work and leaves questions out of background work", () => {
    const snapshot = readRestartSnapshot(beforeQuit());
    assert.deepStrictEqual(
      snapshot.backgroundWork.map((entry) => [entry.threadId, entry.work]),
      [
        ["waiting", ["Reload Calendar"]],
        ["shell", ["pnpm test --watch"]],
      ],
    );
    assert.deepStrictEqual(
      snapshot.delegatedTasks.map((entry) => [entry.threadId, entry.childThreadId]),
      [["parent", "child"]],
    );
    assert.deepStrictEqual(
      snapshot.questions.map((entry) => entry.requestId),
      ["q1"],
    );
    assert.deepStrictEqual(
      snapshot.prWatches.map((entry) => entry.url),
      ["https://github.com/o/r/pull/1"],
    );
    assert.deepStrictEqual(
      snapshot.commandWatches.map((entry) => entry.watchId),
      ["w1"],
    );
  });
});

describe("auditRestart", () => {
  it("passes when the server continued and told everything", () => {
    const db = beforeQuit();
    const snapshot = readRestartSnapshot(db);
    // What the relaunched server does: cancel and continue the cut turn with a note, save the
    // note for the thread that waits on the user, and continue the delegated task's thread.
    db.prepare(
      `UPDATE orchestration_v2_projection_runs SET status = 'cancelled' WHERE run_id = ?`,
    ).run("run:shell");
    note(db, "shell", "run:shell");
    run(db, "run:shell:2", "shell", "running", {
      requestedAt: AFTER,
      payload: { userMessageId: "message:restart-continuation:run:shell" },
    });
    db.prepare(
      `UPDATE orchestration_v2_projection_runs SET status = 'cancelled', completed_at = ?, payload_json = ? WHERE run_id = ?`,
    ).run(
      AFTER,
      JSON.stringify({ restartCancelledBackgroundWork: [{ kind: "shell" }] }),
      "run:waiting",
    );
    run(db, "run:child:2", "child", "running", { requestedAt: AFTER });

    const findings = audit(db, snapshot);
    assert.deepStrictEqual(
      findings.filter((finding) => !finding.ok),
      [],
    );
    assert.strictEqual(findings.length, 6);
  });

  it("flags what came back wrong and tells the agent", () => {
    const db = beforeQuit();
    const snapshot = readRestartSnapshot(db);
    // No note, no saved work, the child never ran, the watch vanished, and the cut turn is
    // still marked running; one schedule never ran.
    db.prepare(
      `UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = 'watcher'`,
    ).run();
    // Due during the restart and never ran; overdue since long before; still running.
    const schedule = db.prepare(`INSERT INTO scheduled_tasks VALUES (?, ?, 1, ?, ?)`);
    schedule.run("s1", "Morning brief", "2026-12-11T16:12:00.000Z", "succeeded");
    schedule.run("s2", "Old backlog", "2026-12-11T09:00:00.000Z", "failed");
    schedule.run("s3", "Long job", "2026-12-11T16:12:00.000Z", "running");

    const problems = audit(db, snapshot).filter((finding) => !finding.ok);
    assert.deepStrictEqual(
      problems.map((finding) => [finding.area, finding.threadId]),
      [
        ["background work", "waiting"],
        ["background work", "shell"],
        ["delegated task", "parent"],
        ["PR watch", "watcher"],
        ["schedule", null],
        ["stuck turn", "shell"],
      ],
    );
    const message = restartNudge(problems[1]!, "11:11 AM ET");
    assert.include(message, "T3 restarted at 11:11 AM ET");
    assert.include(message, "pnpm test --watch");
    assert.isNull(restartNudge(problems[4]!, "11:11 AM ET"));
  });

  it("does not call a queued turn stuck once it starts, and flags a continued turn that failed", () => {
    const db = beforeQuit();
    run(db, "run:queued", "parent", "queued");
    const snapshot = readRestartSnapshot(db);
    db.prepare(
      `UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = 'run:queued'`,
    ).run();
    db.prepare(
      `UPDATE orchestration_v2_projection_runs SET status = 'cancelled' WHERE run_id = 'run:shell'`,
    ).run();
    run(db, "run:shell:2", "shell", "failed", {
      requestedAt: AFTER,
      payload: { userMessageId: "message:restart-continuation:run:shell" },
    });

    const findings = auditRestart(db, {
      snapshot,
      quitAt: QUIT_AT,
      cutRuns: [
        { runId: "run:shell", runStatus: "running" },
        { runId: "run:queued", runStatus: "queued" },
      ],
      nowMs: NOW,
    });
    assert.deepStrictEqual(
      findings
        .filter((finding) => finding.area === "stuck turn" || finding.area === "continued turn")
        .map((finding) => [finding.area, finding.threadId]),
      [["continued turn", "shell"]],
    );
  });

  it("counts a delegated task that finished, even if its thread did not run again", () => {
    const db = beforeQuit();
    const snapshot = readRestartSnapshot(db);
    db.prepare(
      `UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = 'node:task'`,
    ).run();
    const task = audit(db, snapshot).find((finding) => finding.area === "delegated task");
    assert.isTrue(task?.ok);
  });
});
