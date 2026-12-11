import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

export interface CeoVoiceDay {
  /** Local date on the server, YYYY-MM-DD. */
  readonly day: string;
  /** Billed seconds of every voice session closed that day. */
  readonly seconds: number;
  readonly sessions: number;
}

/** How long CEO mode's voice ran each day, which the daily cap is checked against. */
export class CeoVoiceStore extends Context.Service<
  CeoVoiceStore,
  {
    /** Adds a closed session's billed seconds to `day`. */
    readonly addSession: (day: string, seconds: number, at: string) => Effect.Effect<void>;
    readonly day: (day: string) => Effect.Effect<CeoVoiceDay>;
  }
>()("t3/ceoMode/voice/CeoVoiceStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than in a migration, like CeoStore's tables: fork migration ids collide
  // with upstream's, and only CEO mode reads it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS ceo_voice_days (
      day TEXT PRIMARY KEY,
      seconds REAL NOT NULL DEFAULT 0,
      sessions INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);

  const addSession: CeoVoiceStore["Service"]["addSession"] = Effect.fn("CeoVoiceStore.addSession")(
    function* (day, seconds, at) {
      yield* sql`
        INSERT INTO ceo_voice_days (day, seconds, sessions, updated_at)
        VALUES (${day}, ${Math.max(0, seconds)}, 1, ${at})
        ON CONFLICT(day) DO UPDATE SET
          seconds = seconds + excluded.seconds,
          sessions = sessions + 1,
          updated_at = excluded.updated_at
      `;
    },
    // A lost row lets the day spend more than its cap; say so instead of failing the hang-up.
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("CEO mode voice time not saved", { cause }),
    ),
  );

  const day: CeoVoiceStore["Service"]["day"] = (day) =>
    sql<{ readonly seconds: number; readonly sessions: number }>`
      SELECT seconds, sessions FROM ceo_voice_days WHERE day = ${day}
    `.pipe(
      Effect.map((rows) => ({
        day,
        seconds: rows[0]?.seconds ?? 0,
        sessions: rows[0]?.sessions ?? 0,
      })),
      // An unreadable day counts as spent, so a broken table cannot lift the cap.
      Effect.orElseSucceed(() => ({ day, seconds: Number.POSITIVE_INFINITY, sessions: 0 })),
    );

  return CeoVoiceStore.of({ addSession, day });
});

export const layer = Layer.effect(CeoVoiceStore, make);
