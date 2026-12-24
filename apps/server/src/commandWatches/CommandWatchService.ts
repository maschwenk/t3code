import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CommandWatchesError, type CommandWatchesSnapshot } from "@t3tools/contracts/commandWatch";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import {
  COMMAND_WATCH_LIMITS,
  type CommandWatchCheckResult,
  commandWatchWakeMessage,
  decideCommandWatchCheck,
} from "./commandWatchCheck.ts";

export interface CommandWatch {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly command: string;
  readonly everyMs: number;
  readonly endsAt: string;
  readonly nextCheckAt: string;
  readonly lastCheckAt: string | null;
  /** The last failure, or why the check was skipped; null once a check succeeds. */
  readonly lastError: string | null;
}

/** A watch with what the 30-minute watch review reads about it. */
export interface ArmedCommandWatch extends CommandWatch {
  /** When the watch's current command was set. */
  readonly armedAtMs: number;
  readonly lastCheckAtMs: number | null;
  readonly consecutiveFailures: number;
  /** The stdout of the last successful check, cut to its first 2,000 characters. */
  readonly lastOutput: string | null;
}

export class CommandWatchFailedError extends Schema.TaggedError<CommandWatchFailedError>()(
  "CommandWatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not change this thread's command watches.";
  }
}

export class CommandWatchRejectedError extends Schema.TaggedError<CommandWatchRejectedError>()(
  "CommandWatchRejectedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

type CommandWatchError = CommandWatchFailedError | CommandWatchRejectedError;

export class CommandWatchService extends Context.Service<
  CommandWatchService,
  {
    /** Starts a watch, or replaces the thread's watch with the same label. */
    readonly watch: (input: {
      readonly threadId: ThreadId;
      readonly label: string;
      readonly command: string;
      readonly everyMs?: number | undefined;
      readonly endsAfterMs?: number | undefined;
    }) => Effect.Effect<
      { readonly watch: CommandWatch; readonly replaced: boolean },
      CommandWatchError
    >;
    /** Stops one watch by label, or every watch on the thread when no label is given. */
    readonly unwatch: (input: {
      readonly threadId: ThreadId;
      readonly label?: string | undefined;
    }) => Effect.Effect<{ readonly stopped: ReadonlyArray<string> }, CommandWatchError>;
    readonly list: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<CommandWatch>, CommandWatchFailedError>;
    /** The thread's watches now, then again after each change to them. */
    readonly subscribe: (
      threadId: ThreadId,
    ) => Stream.Stream<CommandWatchesSnapshot, CommandWatchesError>;
    /** Every thread's watches that have not ended. */
    readonly armed: Effect.Effect<ReadonlyArray<ArmedCommandWatch>, CommandWatchFailedError>;
    /** Runs every check that is due now. The server loop calls it; tests call it directly. */
    readonly checkDue: Effect.Effect<void>;
  }
>()("t3/commandWatches/CommandWatchService") {}

interface CommandWatchRow {
  readonly watch_id: string;
  readonly thread_id: string;
  readonly label: string;
  readonly command: string;
  readonly every_ms: number;
  readonly created_at_ms: number;
  readonly ends_at_ms: number;
  readonly next_check_at_ms: number;
  readonly last_check_at_ms: number | null;
  readonly last_wake_output_sha256: string | null;
  readonly consecutive_failures: number;
  readonly failure_reported: number;
  readonly last_error: string | null;
  readonly last_output: string | null;
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const toWatch = (row: CommandWatchRow): CommandWatch => ({
  id: row.watch_id,
  threadId: ThreadId.make(row.thread_id),
  label: row.label,
  command: row.command,
  everyMs: row.every_ms,
  endsAt: iso(row.ends_at_ms),
  nextCheckAt: iso(row.next_check_at_ms),
  lastCheckAt: row.last_check_at_ms === null ? null : iso(row.last_check_at_ms),
  lastError: row.last_error,
});

// Larger output is cut before hashing; a check that prints this much is not a useful signal.
const MAX_CHECK_OUTPUT_BYTES = 256 * 1024;
// How often the loop looks for due checks; a check runs at most this late.
const LOOP_INTERVAL = "5 seconds";
const CHECK_CONCURRENCY = 4;

const tail = (text: string, maxChars: number) =>
  text.length <= maxChars ? text : `…${text.slice(text.length - maxChars)}`;

const LAST_OUTPUT_CHARS = 2_000;
const head = (text: string, maxChars: number) => {
  if (text.length <= maxChars) return text;
  // Never end on half of a surrogate pair; provider JSON parsers reject a lone one.
  const last = text.charCodeAt(maxChars - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars)}…`;
};

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than in a migration: fork migration ids collide with upstream's
  // (see reconcileForkMigration.ts), and only this service reads the table.
  // One row per command a thread asked the server to rerun on a timer (watch_command); times
  // are epoch milliseconds.
  yield* Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS command_watches (
        watch_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        label TEXT NOT NULL,
        command TEXT NOT NULL,
        every_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        ends_at_ms INTEGER NOT NULL,
        next_check_at_ms INTEGER NOT NULL,
        last_check_at_ms INTEGER,
        last_wake_output_sha256 TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        failure_reported INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_output TEXT
      )
    `;
    // Tables made by the first dev build of watch_command lack it.
    const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(command_watches)`;
    if (!columns.some((column) => column.name === "last_output")) {
      yield* sql`ALTER TABLE command_watches ADD COLUMN last_output TEXT`;
    }
    yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_command_watches_thread_label
      ON command_watches(thread_id, label)
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS idx_command_watches_next_check
      ON command_watches(next_check_at_ms)
    `;
  }).pipe(Effect.orDie);
  const engine = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const processes = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;

  const sha256 = (text: string) =>
    digest.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode));

  const uuid = random.uuidV4().pipe(Effect.orDie);
  // Thread ids whose watches changed, for the thread details panel.
  const changes = yield* PubSub.unbounded<string>();
  const changed = (threadId: string) => PubSub.publish(changes, threadId);
  const failed = (cause: unknown) => new CommandWatchFailedError({ cause });
  const rejected = (reason: string) => new CommandWatchRejectedError({ reason });

  const rowsFor = (threadId: ThreadId) =>
    sql<CommandWatchRow>`
      SELECT * FROM command_watches WHERE thread_id = ${threadId} ORDER BY created_at_ms
    `.pipe(Effect.mapError(failed));

  const list: CommandWatchService["Service"]["list"] = (threadId) =>
    rowsFor(threadId).pipe(Effect.map((rows) => rows.map(toWatch)));

  const watch: CommandWatchService["Service"]["watch"] = Effect.fn("CommandWatchService.watch")(
    function* (input) {
      const label = input.label.trim();
      const command = input.command.trim();
      if (label === "" || label.length > 80)
        return yield* rejected("Give the watch a short label (1-80 characters).");
      if (command === "") return yield* rejected("Give the watch a command to run.");
      const everyMs = input.everyMs ?? COMMAND_WATCH_LIMITS.defaultEveryMs;
      if (everyMs < COMMAND_WATCH_LIMITS.minEveryMs)
        return yield* rejected(
          `everyMs must be at least ${COMMAND_WATCH_LIMITS.minEveryMs} (30 seconds).`,
        );
      const endsAfterMs = input.endsAfterMs ?? COMMAND_WATCH_LIMITS.defaultEndsAfterMs;
      if (endsAfterMs < everyMs || endsAfterMs > COMMAND_WATCH_LIMITS.maxEndsAfterMs)
        return yield* rejected(
          "endsAfterMs must be at least everyMs and at most 604800000 (7 days).",
        );

      const thread = yield* engine.getThreadShell(input.threadId).pipe(Effect.mapError(failed));
      if (thread === null || thread.deletedAt !== null)
        return yield* rejected(`Thread ${input.threadId} was not found.`);
      if (thread.runtimeMode !== "full-access")
        return yield* rejected(
          "Only a thread in full-access mode can watch a command: the server runs it on a timer after your turn ends.",
        );

      const existing = yield* rowsFor(input.threadId);
      const previous = existing.find((row) => row.label === label);
      if (previous === undefined && existing.length >= COMMAND_WATCH_LIMITS.maxPerThread)
        return yield* rejected(
          `This thread already has ${COMMAND_WATCH_LIMITS.maxPerThread} watches. Stop one with unwatch_command first.`,
        );

      const now = yield* Clock.currentTimeMillis;
      const id = previous?.watch_id ?? `cw_${(yield* uuid).replaceAll("-", "")}`;
      // A changed command starts over, so its first non-empty output wakes the thread, and the
      // watch review treats it as newly armed.
      const keepState = previous !== undefined && previous.command === command;
      yield* sql`
        INSERT INTO command_watches (
          watch_id, thread_id, label, command, every_ms, created_at_ms, ends_at_ms,
          next_check_at_ms, last_check_at_ms, last_wake_output_sha256,
          consecutive_failures, failure_reported, last_error, last_output
        ) VALUES (
          ${id}, ${input.threadId}, ${label}, ${command}, ${everyMs},
          ${keepState ? previous.created_at_ms : now}, ${now + endsAfterMs},
          ${now}, ${keepState ? previous.last_check_at_ms : null},
          ${keepState ? previous.last_wake_output_sha256 : null},
          ${keepState ? previous.consecutive_failures : 0},
          ${keepState ? previous.failure_reported : 0},
          ${keepState ? previous.last_error : null},
          ${keepState ? previous.last_output : null}
        )
        ON CONFLICT (watch_id) DO UPDATE SET
          command = excluded.command,
          every_ms = excluded.every_ms,
          created_at_ms = excluded.created_at_ms,
          ends_at_ms = excluded.ends_at_ms,
          next_check_at_ms = excluded.next_check_at_ms,
          last_check_at_ms = excluded.last_check_at_ms,
          last_wake_output_sha256 = excluded.last_wake_output_sha256,
          consecutive_failures = excluded.consecutive_failures,
          failure_reported = excluded.failure_reported,
          last_error = excluded.last_error,
          last_output = excluded.last_output
      `.pipe(Effect.mapError(failed));
      const saved = (yield* rowsFor(input.threadId)).find((row) => row.watch_id === id);
      if (saved === undefined) return yield* failed("The watch was not saved.");
      yield* changed(input.threadId);
      return { watch: toWatch(saved), replaced: previous !== undefined };
    },
  );

  const unwatch: CommandWatchService["Service"]["unwatch"] = Effect.fn(
    "CommandWatchService.unwatch",
  )(function* (input) {
    const rows = yield* rowsFor(input.threadId);
    const label = input.label?.trim();
    const matching = label === undefined ? rows : rows.filter((row) => row.label === label);
    if (label !== undefined && matching.length === 0)
      return yield* rejected(
        rows.length === 0
          ? "This thread has no command watches."
          : `No watch is labeled "${label}". This thread's watches: ${rows.map((row) => `"${row.label}"`).join(", ")}.`,
      );
    for (const row of matching) {
      yield* sql`DELETE FROM command_watches WHERE watch_id = ${row.watch_id}`.pipe(
        Effect.mapError(failed),
      );
    }
    if (matching.length > 0) yield* changed(input.threadId);
    return { stopped: matching.map((row) => row.label) };
  });

  const remove = (row: CommandWatchRow) =>
    sql`DELETE FROM command_watches WHERE watch_id = ${row.watch_id}`.pipe(
      Effect.andThen(changed(row.thread_id)),
    );

  const runCommand = (row: CommandWatchRow, cwd: string) =>
    processes
      .run({
        command: "/bin/sh",
        args: ["-c", row.command],
        cwd,
        env: { T3CODE_THREAD_ID: row.thread_id },
        timeout: `${COMMAND_WATCH_LIMITS.checkTimeoutMs} millis`,
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: MAX_CHECK_OUTPUT_BYTES,
        outputMode: "truncate",
      })
      .pipe(
        Effect.flatMap((output): Effect.Effect<CommandWatchCheckResult> => {
          const stderr = output.stderr.trim() === "" ? "" : `\n${tail(output.stderr.trim(), 2000)}`;
          if (output.timedOut)
            return Effect.succeed({
              type: "failure",
              detail: `Timed out after ${COMMAND_WATCH_LIMITS.checkTimeoutMs / 1000} s.${stderr}`,
            });
          if (output.code !== 0)
            return Effect.succeed({
              type: "failure",
              detail: `Exited with code ${output.code ?? "unknown"}.${stderr}`,
            });
          const text = output.stdout.trimEnd();
          return sha256(text).pipe(
            Effect.map((outputSha256) => ({ type: "output", output: text, outputSha256 })),
          );
        }),
        Effect.catch((error) =>
          Effect.succeed<CommandWatchCheckResult>({
            type: "failure",
            detail: `Could not run the command: ${error.message}`,
          }),
        ),
      );

  const checkOne = Effect.fn("CommandWatchService.checkOne")(function* (row: CommandWatchRow) {
    const now = yield* Clock.currentTimeMillis;
    const thread = yield* engine.getThreadShell(ThreadId.make(row.thread_id));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      yield* remove(row);
      return;
    }
    const next = now + row.every_ms;
    // The mode can change after the watch starts; skip until it is full access again.
    if (thread.runtimeMode !== "full-access") {
      yield* sql`
        UPDATE command_watches
        SET next_check_at_ms = ${next}, last_error = ${"Skipped: the thread is no longer in full-access mode."}
        WHERE watch_id = ${row.watch_id}
      `;
      return;
    }
    const project = yield* projects
      .getShell(thread.projectId)
      .pipe(Effect.map(Option.getOrUndefined));
    const cwd = thread.worktreePath ?? project?.workspaceRoot;
    const result: CommandWatchCheckResult =
      cwd === undefined
        ? { type: "failure", detail: "The thread has no worktree and its project was not found." }
        : yield* runCommand(row, cwd);
    const decision = decideCommandWatchCheck(
      {
        lastWakeOutputSha256: row.last_wake_output_sha256,
        consecutiveFailures: row.consecutive_failures,
        failureReported: row.failure_reported === 1,
      },
      result,
    );
    if (decision.wake !== null) {
      const message = commandWatchWakeMessage(row, decision.wake);
      const id = yield* uuid;
      // State is saved only after the wake is accepted, so a failed wake is retried next check.
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:command-watch:${row.thread_id}:${id}`),
        threadId: ThreadId.make(row.thread_id),
        messageId: MessageId.make(`message:command-watch:${id}`),
        text: message.text,
        notification: {
          source: { kind: "monitor" },
          outcome: decision.wake.kind === "output" ? "updated" : "failed",
          summary: message.summary,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }
    yield* sql`
      UPDATE command_watches SET
        next_check_at_ms = ${next},
        last_check_at_ms = ${now},
        last_wake_output_sha256 = ${decision.state.lastWakeOutputSha256},
        consecutive_failures = ${decision.state.consecutiveFailures},
        failure_reported = ${decision.state.failureReported ? 1 : 0},
        last_error = ${result.type === "failure" ? result.detail : null},
        last_output = ${result.type === "output" ? head(result.output, LAST_OUTPUT_CHARS) : row.last_output}
      WHERE watch_id = ${row.watch_id}
    `;
    yield* changed(row.thread_id);
  });

  const armed: CommandWatchService["Service"]["armed"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<CommandWatchRow>`
      SELECT * FROM command_watches WHERE ends_at_ms > ${now} ORDER BY created_at_ms
    `;
    return rows.map((row): ArmedCommandWatch => ({
      ...toWatch(row),
      armedAtMs: row.created_at_ms,
      lastCheckAtMs: row.last_check_at_ms,
      consecutiveFailures: row.consecutive_failures,
      lastOutput: row.last_output,
    }));
  }).pipe(Effect.mapError(failed));

  const checkDue: CommandWatchService["Service"]["checkDue"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    // A watch past its end stops without waking the thread.
    const ended = yield* sql<{ readonly thread_id: string }>`
      DELETE FROM command_watches WHERE ends_at_ms <= ${now} RETURNING thread_id
    `;
    yield* Effect.forEach(new Set(ended.map((row) => row.thread_id)), changed, { discard: true });
    const due = yield* sql<CommandWatchRow>`
      SELECT * FROM command_watches WHERE next_check_at_ms <= ${now}
      ORDER BY next_check_at_ms LIMIT 50
    `;
    yield* Effect.forEach(
      due,
      (row) =>
        checkOne(row).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Command watch check failed", { watchId: row.watch_id, cause }),
          ),
        ),
      { concurrency: CHECK_CONCURRENCY, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Command watch sweep failed", { cause })),
    Effect.withSpan("CommandWatchService.checkDue"),
  );

  // Waits for startup recovery like the other server loops; one sweep at a time.
  yield* forkParked(checkDue.pipe(Effect.andThen(Effect.sleep(LOOP_INTERVAL)), Effect.forever));

  const subscribe: CommandWatchService["Service"]["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        const snapshot = list(threadId).pipe(
          Effect.map((watches) => ({ watches })),
          // oxlint-disable-next-line t3code/require-error-cause -- The watch list RPC reports only a message and keeps local database details private.
          Effect.mapError(() => new CommandWatchesError({ message: "Could not list watches." })),
        );
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((changedThreadId) => changedThreadId === threadId),
            Stream.mapEffect(() => snapshot),
          ),
        );
      }),
    );

  return CommandWatchService.of({ watch, unwatch, list, subscribe, armed, checkDue });
});

export const layer = Layer.effect(CommandWatchService, make);
