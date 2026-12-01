import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One row per command a thread asked the server to rerun on a timer (watch_command). The
  // server wakes the thread when the command's output changes; times are epoch milliseconds.
  // Fork-only, so every statement is idempotent in case an upstream migration takes this id.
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
      last_error TEXT
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_command_watches_thread_label
    ON command_watches(thread_id, label)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_command_watches_next_check
    ON command_watches(next_check_at_ms)
  `;
});
