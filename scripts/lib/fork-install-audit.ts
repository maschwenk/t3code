// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Host-side helpers for install-fork-desktop.ts, which has no Effect runtime.
/**
 * Everything else a restart can cut besides working turns: background commands and watchers,
 * delegated tasks, questions to the user, PR and command watches, and schedules. The installer
 * snapshots them just before it quits the app, then checks after the relaunch that each one came
 * back or that its agent was told it stopped, so no agent keeps waiting on work that is gone.
 */
import type * as NodeSqlite from "node:sqlite";

const OPEN_ITEM_STATUSES = ["pending", "running", "waiting"] as const;
const ACTIVE_TASK_STATUSES = new Set(["pending", "running", "waiting", "starting", "queued"]);
/** Tools that ask the user a question. A pending question is checked on its own, not as work. */
const QUESTION_TOOLS = new Set(["AskUserQuestion", "request_user_input"]);
const CONTINUATION_PREFIX = "message:restart-continuation:";
/** Grace for the server to catch up on a watch check or a schedule after it starts. */
const OVERDUE_MS = 5 * 60_000;

export interface RestartSnapshot {
  /** Threads with background commands, watchers, subagents or tools that the quit stops. */
  readonly backgroundWork: ReadonlyArray<{
    readonly threadId: string;
    readonly title: string;
    readonly work: ReadonlyArray<string>;
  }>;
  /** Tasks handed to another thread, which should continue there after the restart. */
  readonly delegatedTasks: ReadonlyArray<{
    readonly threadId: string;
    readonly title: string;
    readonly taskId: string;
    readonly childThreadId: string;
    readonly label: string;
  }>;
  readonly questions: ReadonlyArray<{
    readonly threadId: string;
    readonly title: string;
    readonly requestId: string;
  }>;
  readonly prWatches: ReadonlyArray<{
    readonly threadId: string;
    readonly title: string;
    readonly url: string;
    readonly startedAt: string;
  }>;
  readonly commandWatches: ReadonlyArray<{
    readonly threadId: string;
    readonly title: string;
    readonly watchId: string;
    readonly label: string;
    readonly endsAtMs: number | null;
  }>;
}

export type AuditArea =
  | "background work"
  | "delegated task"
  | "question"
  | "PR watch"
  | "command watch"
  | "schedule"
  | "stuck turn"
  | "continued turn";

export interface AuditFinding {
  readonly area: AuditArea;
  readonly ok: boolean;
  readonly threadId: string | null;
  readonly title: string;
  readonly detail: string;
}

interface ThreadRow {
  readonly threadId: string;
  readonly title: string;
}

/** What the quit is about to stop, read just before it. */
export function readRestartSnapshot(db: NodeSqlite.DatabaseSync): RestartSnapshot {
  const titles = new Map(
    (
      db
        .prepare(
          `SELECT thread_id AS threadId, title FROM orchestration_v2_projection_threads
            WHERE archived_at IS NULL AND deleted_at IS NULL`,
        )
        .all() as unknown as ReadonlyArray<ThreadRow>
    ).map((row) => [row.threadId, row.title]),
  );
  const work = new Map<string, Array<string>>();
  const addWork = (threadId: string, label: string) => {
    if (!titles.has(threadId)) return;
    const labels = work.get(threadId) ?? [];
    if (!labels.includes(label)) labels.push(label);
    work.set(threadId, labels);
  };

  const providerThreads = db
    .prepare(
      `SELECT thread_id AS threadId, payload_json AS payload
         FROM orchestration_v2_projection_provider_threads
        WHERE json_array_length(json_extract(payload_json, '$.pendingBackgroundTasks')) > 0`,
    )
    .all() as unknown as ReadonlyArray<{ threadId: string; payload: string }>;
  for (const row of providerThreads) {
    const tasks = parseRecord(row.payload).pendingBackgroundTasks;
    if (!Array.isArray(tasks)) continue;
    for (const task of tasks) {
      if (!isRecord(task)) continue;
      addWork(row.threadId, text(task.description) ?? text(task.taskId) ?? "background task");
    }
  }

  const delegatedTasks: Array<RestartSnapshot["delegatedTasks"][number]> = [];
  const items = db
    .prepare(
      `SELECT thread_id AS threadId, turn_item_id AS itemId, type, payload_json AS payload
         FROM orchestration_v2_projection_turn_items
        WHERE status IN (${OPEN_ITEM_STATUSES.map(() => "?").join(", ")})
          AND type IN ('command_execution', 'dynamic_tool', 'subagent')`,
    )
    .all(...OPEN_ITEM_STATUSES) as unknown as ReadonlyArray<{
    threadId: string;
    itemId: string;
    type: string;
    payload: string;
  }>;
  for (const row of items) {
    const item = parseRecord(row.payload);
    if (row.type === "subagent" && item.origin === "app_owned") {
      const childThreadId = text(item.childThreadId);
      if (childThreadId !== undefined && titles.has(row.threadId)) {
        delegatedTasks.push({
          threadId: row.threadId,
          title: titles.get(row.threadId)!,
          // The subagents table keys tasks by their node id, which the item carries.
          taskId: text(item.subagentId) ?? row.itemId,
          childThreadId,
          label: text(item.title) ?? "delegated task",
        });
        continue;
      }
    }
    if (row.type === "dynamic_tool" && QUESTION_TOOLS.has(String(item.toolName))) continue;
    addWork(
      row.threadId,
      text(item.input) ?? text(item.title) ?? text(item.toolName) ?? `background ${row.type}`,
    );
  }

  const questions = (
    db
      .prepare(
        `SELECT thread_id AS threadId, runtime_request_id AS requestId
           FROM orchestration_v2_projection_runtime_requests
          WHERE status = 'pending' AND kind NOT IN ('dynamic_tool_call', 'auth_refresh')`,
      )
      .all() as unknown as ReadonlyArray<{ threadId: string; requestId: string }>
  )
    .filter((row) => titles.has(row.threadId))
    .map((row) => ({ ...row, title: titles.get(row.threadId)! }));

  const prWatches: Array<RestartSnapshot["prWatches"][number]> = [];
  const watched = db
    .prepare(
      `SELECT thread_id AS threadId, payload_json AS payload
         FROM orchestration_v2_projection_threads
        WHERE archived_at IS NULL AND deleted_at IS NULL AND payload_json LIKE '%"watch":{%'`,
    )
    .all() as unknown as ReadonlyArray<{ threadId: string; payload: string }>;
  for (const row of watched) {
    for (const watch of findWatches(parseRecord(row.payload))) {
      prWatches.push({ threadId: row.threadId, title: titles.get(row.threadId)!, ...watch });
    }
  }

  const commandWatches = (
    db
      .prepare(
        `SELECT thread_id AS threadId, watch_id AS watchId, label, ends_at_ms AS endsAtMs
           FROM command_watches`,
      )
      .all() as unknown as ReadonlyArray<{
      threadId: string;
      watchId: string;
      label: string;
      endsAtMs: number | null;
    }>
  )
    .filter((row) => titles.has(row.threadId))
    .map((row) => ({ ...row, title: titles.get(row.threadId)! }));

  return {
    backgroundWork: [...work].map(([threadId, labels]) => ({
      threadId,
      title: titles.get(threadId)!,
      work: labels,
    })),
    delegatedTasks,
    questions,
    prWatches,
    commandWatches,
  };
}

/** PR links with a running watch, wherever the thread's payload keeps them. */
function findWatches(node: unknown): ReadonlyArray<{ url: string; startedAt: string }> {
  if (Array.isArray(node)) return node.flatMap(findWatches);
  if (!isRecord(node)) return [];
  const found: Array<{ url: string; startedAt: string }> = [];
  const watch = node.watch;
  const url = text(node.url);
  if (isRecord(watch) && typeof watch.startedAt === "string" && url !== undefined) {
    found.push({ url, startedAt: watch.startedAt });
  }
  for (const value of Object.values(node)) found.push(...findWatches(value));
  return found;
}

/**
 * Checks the snapshot against the database after the relaunch. `cutRuns` are the turns the quit
 * cut, which the server should have continued. Read-only.
 */
export function auditRestart(
  db: NodeSqlite.DatabaseSync,
  input: {
    readonly snapshot: RestartSnapshot;
    readonly quitAt: string;
    readonly cutRuns: ReadonlyArray<{ readonly runId: string; readonly runStatus: string }>;
    readonly nowMs: number;
  },
): ReadonlyArray<AuditFinding> {
  const { snapshot, quitAt, nowMs } = input;
  const findings: Array<AuditFinding> = [];
  const add = (finding: AuditFinding) => findings.push(finding);

  const told = db.prepare(
    `SELECT 1 FROM orchestration_v2_projection_messages
      WHERE thread_id = ? AND message_id LIKE '${CONTINUATION_PREFIX}%' AND created_at >= ? LIMIT 1`,
  );
  // A thread that waits on the user gets the note with its next turn instead.
  const saved = db.prepare(
    `SELECT 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ? AND completed_at >= ?
        AND json_array_length(json_extract(payload_json, '$.restartCancelledBackgroundWork')) > 0
      LIMIT 1`,
  );
  const ranSince = db.prepare(
    `SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id = ? AND requested_at >= ? LIMIT 1`,
  );
  for (const entry of snapshot.backgroundWork) {
    const what = entry.work.join("; ");
    const ok =
      told.get(entry.threadId, quitAt) !== undefined ||
      saved.get(entry.threadId, quitAt) !== undefined;
    add({
      area: "background work",
      ok,
      threadId: entry.threadId,
      title: entry.title,
      detail: ok ? `agent told: ${what}` : `agent never told this stopped: ${what}`,
    });
  }

  const task = db.prepare(
    `SELECT status FROM orchestration_v2_projection_subagents WHERE subagent_id = ? AND thread_id = ?`,
  );
  for (const entry of snapshot.delegatedTasks) {
    const status = (task.get(entry.taskId, entry.threadId) as { status: string } | undefined)
      ?.status;
    const ok =
      ranSince.get(entry.childThreadId, quitAt) !== undefined ||
      (status !== undefined && !ACTIVE_TASK_STATUSES.has(status));
    add({
      area: "delegated task",
      ok,
      threadId: entry.threadId,
      title: entry.title,
      detail: ok
        ? `"${entry.label}" continued`
        : `"${entry.label}" did not continue in its own thread`,
    });
  }

  const request = db.prepare(
    `SELECT status FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id = ?`,
  );
  for (const entry of snapshot.questions) {
    const status = (request.get(entry.requestId) as { status: string } | undefined)?.status;
    const ok =
      status === "pending" ||
      status === "resolved" ||
      ranSince.get(entry.threadId, quitAt) !== undefined;
    add({
      area: "question",
      ok,
      threadId: entry.threadId,
      title: entry.title,
      detail: ok ? "question to you kept" : `question to you lost (${status ?? "gone"})`,
    });
  }

  const threadPayload = db.prepare(
    `SELECT payload_json AS payload FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
  );
  for (const entry of snapshot.prWatches) {
    const payload = (threadPayload.get(entry.threadId) as { payload: string } | undefined)?.payload;
    // A watch that ended on its own (merge, close, unwatch) keeps its start time as `endedWatch`.
    const ok = payload?.includes(entry.startedAt) === true;
    add({
      area: "PR watch",
      ok,
      threadId: entry.threadId,
      title: entry.title,
      detail: ok ? `${entry.url} still watched` : `watch on ${entry.url} lost`,
    });
  }

  const commandWatch = db.prepare(
    `SELECT next_check_at_ms AS nextCheckAtMs FROM command_watches WHERE watch_id = ?`,
  );
  for (const entry of snapshot.commandWatches) {
    // Watches live in the database, so a restart cannot delete one: a missing row was ended on
    // purpose (unwatch, an archived thread, its end time). One that stopped checking is the risk.
    const row = commandWatch.get(entry.watchId) as { nextCheckAtMs: number | null } | undefined;
    const overdue = row?.nextCheckAtMs != null && row.nextCheckAtMs < nowMs - OVERDUE_MS;
    add({
      area: "command watch",
      ok: !overdue,
      threadId: entry.threadId,
      title: entry.title,
      detail: `"${entry.label}" ${row === undefined ? "ended" : overdue ? "stopped checking" : "still checking"}`,
    });
  }

  // Only schedules that came due around the restart: one overdue for longer, or still running,
  // is not the restart's doing.
  const overdueSchedules = db
    .prepare(
      `SELECT title FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at >= ? AND next_run_at < ?
          AND coalesce(last_run_status, '') <> 'running'`,
    )
    .all(
      new Date(Date.parse(quitAt) - OVERDUE_MS).toISOString(),
      new Date(nowMs - OVERDUE_MS).toISOString(),
    ) as unknown as ReadonlyArray<{ title: string }>;
  for (const schedule of overdueSchedules) {
    add({
      area: "schedule",
      ok: false,
      threadId: null,
      title: schedule.title,
      detail: "came due around the restart and did not run",
    });
  }

  const runNow = db.prepare(
    `SELECT runs.thread_id AS threadId, threads.title AS title, runs.status AS status
       FROM orchestration_v2_projection_runs AS runs
       JOIN orchestration_v2_projection_threads AS threads USING (thread_id)
      WHERE runs.run_id = ?`,
  );
  const continuation = db.prepare(
    `SELECT runs.thread_id AS threadId, threads.title AS title, runs.status AS status
       FROM orchestration_v2_projection_runs AS runs
       JOIN orchestration_v2_projection_threads AS threads USING (thread_id)
      WHERE json_extract(runs.payload_json, '$.userMessageId') = ?`,
  );
  type RunNow = { threadId: string; title: string; status: string };
  for (const cut of input.cutRuns) {
    // The server cancels a turn the quit cut and continues it as a new one. A cut turn still
    // marked working never got either. (A queued turn may simply have started since.)
    const now = runNow.get(cut.runId) as RunNow | undefined;
    if (cut.runStatus !== "queued" && (now?.status === "running" || now?.status === "starting")) {
      add({
        area: "stuck turn",
        ok: false,
        threadId: now.threadId,
        title: now.title,
        detail: `turn cut by the restart is still marked ${now.status}`,
      });
    }
    const continued = continuation.get(`${CONTINUATION_PREFIX}${cut.runId}`) as RunNow | undefined;
    if (continued?.status === "failed") {
      add({
        area: "continued turn",
        ok: false,
        threadId: continued.threadId,
        title: continued.title,
        detail: "the turn T3 continued after the restart failed",
      });
    }
  }
  return findings;
}

/**
 * The message that tells an agent what the restart took from it, or null when its finding needs
 * nothing from the agent.
 */
export function restartNudge(finding: AuditFinding, quitAtLabel: string): string | null {
  if (finding.ok || finding.threadId === null) return null;
  const opening = `T3 restarted at ${quitAtLabel} to install an update.`;
  switch (finding.area) {
    case "background work":
      return `${opening} It stopped this work before it finished, and nothing told you until now: ${finding.detail.replace(/^agent never told this stopped: /, "")}. It will not report back on its own. Check whether it finished, restart what you still need, and don't keep waiting on it.`;
    case "delegated task":
      return `${opening} Your delegated task ${finding.detail.replace(/ did not continue in its own thread$/, "")} did not continue after it, so it will not report back. Check its thread and start it again if you still need it.`;
    case "question":
      return `${opening} Your question to the user was lost. Ask it again if you still need the answer.`;
    case "PR watch":
      return `${opening} Your ${finding.detail.replace(/ lost$/, "")} was lost. Watch it again if you still need it.`;
    case "command watch":
      return `${opening} Your watch ${finding.detail.replace(/ stopped checking$/, "")} has not checked since. Start it again if you still need it.`;
    case "stuck turn":
    case "continued turn":
      return `${opening} Your turn was cut short and did not continue. Continue where you left off; before repeating anything that changes state, check that it did not already take effect.`;
    default:
      return null;
  }
}

/** One line, such as "41 checked, 2 problems (background work, PR watch)". */
export function summarizeAudit(findings: ReadonlyArray<AuditFinding>): string {
  const problems = findings.filter((finding) => !finding.ok);
  if (problems.length === 0) return `${findings.length} checked, no problems`;
  const areas = [...new Set(problems.map((finding) => finding.area))].join(", ");
  return `${findings.length} checked, ${problems.length} problem(s) (${areas})`;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
}

function parseRecord(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
