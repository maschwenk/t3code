import { CeoBrief, type CeoDay, type CeoRecord } from "@t3tools/contracts/ceoMode";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };

const BriefJson = Schema.fromJsonString(CeoBrief);
const encodeBrief = Schema.encodeEffect(BriefJson);
const decodeBrief = Schema.decodeUnknownOption(BriefJson);

const HOUR_MS = 60 * 60 * 1000;

/** What to add to a day's numbers. Peaks and streaks keep the larger value. */
export interface CeoDayDelta {
  readonly workingMs?: number;
  readonly peakWorking?: number;
  readonly cardsAnswered?: number;
  readonly bestStreak?: number;
}

export interface CeoDays {
  readonly today: CeoDay;
  readonly records: {
    readonly peakWorking: CeoRecord | null;
    readonly workingHours: CeoRecord | null;
    readonly bestStreak: CeoRecord | null;
  };
}

interface DayRow {
  readonly day: string;
  readonly peak_working: number;
  readonly working_ms: number;
  readonly cards_answered: number;
  readonly best_streak: number;
}

const toDay = (row: DayRow): CeoDay => ({
  day: row.day,
  peakWorking: row.peak_working,
  workingHours: row.working_ms / HOUR_MS,
  cardsAnswered: row.cards_answered,
  bestStreak: row.best_streak,
});

const emptyDay = (day: string): CeoDay => ({
  day,
  peakWorking: 0,
  workingHours: 0,
  cardsAnswered: 0,
  bestStreak: 0,
});

/** CEO mode's own tables: written briefs, settles the user confirmed, and each day's numbers. */
export class CeoStore extends Context.Service<
  CeoStore,
  {
    /** The thread's brief, while it was written for `briefKey`. */
    readonly getBrief: (
      threadId: ThreadId,
      briefKey: string,
    ) => Effect.Effect<Option.Option<CeoBrief>>;
    /** Keeps one brief per thread; a newer one replaces it. */
    readonly putBrief: (brief: CeoBrief) => Effect.Effect<void>;
    /** The user left a settled thread settled from its card; its quick check stays quiet at `briefKey`. */
    readonly confirmSettled: (
      threadId: ThreadId,
      briefKey: string,
      at: string,
    ) => Effect.Effect<void>;
    readonly confirmedSettles: Effect.Effect<ReadonlyMap<ThreadId, string>>;
    readonly addToDay: (day: string, delta: CeoDayDelta, at: string) => Effect.Effect<void>;
    readonly days: (today: string) => Effect.Effect<CeoDays>;
  }
>()("t3/ceoMode/CeoStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than in a migration: fork migration ids collide with upstream's
  // (see reconcileForkMigration.ts), and only CEO mode reads these tables.
  yield* Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS ceo_briefs (
        thread_id TEXT PRIMARY KEY,
        brief_key TEXT NOT NULL,
        written_at TEXT NOT NULL,
        brief_json TEXT NOT NULL,
        server_version TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS ceo_settle_confirmations (
        thread_id TEXT PRIMARY KEY,
        brief_key TEXT NOT NULL,
        confirmed_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS ceo_fleet_days (
        day TEXT PRIMARY KEY,
        peak_working INTEGER NOT NULL DEFAULT 0,
        working_ms INTEGER NOT NULL DEFAULT 0,
        cards_answered INTEGER NOT NULL DEFAULT 0,
        best_streak INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `;
  }).pipe(Effect.orDie);

  const logFailure = (message: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning(message, { cause }),
    );

  const getBrief: CeoStore["Service"]["getBrief"] = (threadId, briefKey) =>
    sql<{ readonly brief_json: string }>`
      SELECT brief_json FROM ceo_briefs WHERE thread_id = ${threadId} AND brief_key = ${briefKey}
    `.pipe(
      Effect.map((rows) =>
        rows[0] === undefined ? Option.none() : decodeBrief(rows[0].brief_json),
      ),
      Effect.orElseSucceed(() => Option.none()),
    );

  const putBrief: CeoStore["Service"]["putBrief"] = Effect.fn("CeoStore.putBrief")(
    function* (brief) {
      const json = yield* encodeBrief(brief);
      yield* sql`
        INSERT OR REPLACE INTO ceo_briefs (thread_id, brief_key, written_at, brief_json, server_version)
        VALUES (${brief.threadId}, ${brief.briefKey}, ${brief.writtenAt}, ${json}, ${packageJson.version})
      `;
    },
    // A lost row only costs a rewrite the next time the card comes up.
    logFailure("CEO mode brief not cached"),
  );

  const confirmSettled: CeoStore["Service"]["confirmSettled"] = Effect.fn(
    "CeoStore.confirmSettled",
  )(function* (threadId, briefKey, at) {
    yield* sql`
      INSERT OR REPLACE INTO ceo_settle_confirmations (thread_id, brief_key, confirmed_at)
      VALUES (${threadId}, ${briefKey}, ${at})
    `;
  }, logFailure("CEO mode settle confirmation not saved"));

  const confirmedSettles: CeoStore["Service"]["confirmedSettles"] = sql<{
    readonly thread_id: string;
    readonly brief_key: string;
  }>`SELECT thread_id, brief_key FROM ceo_settle_confirmations`.pipe(
    Effect.map(
      (rows) => new Map(rows.map((row) => [ThreadId.make(row.thread_id), row.brief_key] as const)),
    ),
    Effect.orElseSucceed(() => new Map<ThreadId, string>()),
  );

  const addToDay: CeoStore["Service"]["addToDay"] = Effect.fn("CeoStore.addToDay")(function* (
    day,
    delta,
    at,
  ) {
    yield* sql`
        INSERT INTO ceo_fleet_days (day, peak_working, working_ms, cards_answered, best_streak, updated_at)
        VALUES (
          ${day}, ${delta.peakWorking ?? 0}, ${Math.round(delta.workingMs ?? 0)},
          ${delta.cardsAnswered ?? 0}, ${delta.bestStreak ?? 0}, ${at}
        )
        ON CONFLICT(day) DO UPDATE SET
          peak_working = MAX(peak_working, excluded.peak_working),
          working_ms = working_ms + excluded.working_ms,
          cards_answered = cards_answered + excluded.cards_answered,
          best_streak = MAX(best_streak, excluded.best_streak),
          updated_at = excluded.updated_at
      `;
  }, logFailure("CEO mode day numbers not saved"));

  const firstDay = (rows: ReadonlyArray<DayRow>) => (rows[0] === undefined ? null : toDay(rows[0]));

  const days: CeoStore["Service"]["days"] = Effect.fn("CeoStore.days")(
    function* (today) {
      const rows = yield* sql<DayRow>`
        SELECT day, peak_working, working_ms, cards_answered, best_streak
        FROM ceo_fleet_days WHERE day = ${today}
      `;
      // A tie keeps the earlier day's record.
      const peak = firstDay(
        yield* sql<DayRow>`
          SELECT day, peak_working, working_ms, cards_answered, best_streak FROM ceo_fleet_days
          WHERE peak_working > 0 ORDER BY peak_working DESC, day ASC LIMIT 1
        `,
      );
      const hours = firstDay(
        yield* sql<DayRow>`
          SELECT day, peak_working, working_ms, cards_answered, best_streak FROM ceo_fleet_days
          WHERE working_ms > 0 ORDER BY working_ms DESC, day ASC LIMIT 1
        `,
      );
      const streak = firstDay(
        yield* sql<DayRow>`
          SELECT day, peak_working, working_ms, cards_answered, best_streak FROM ceo_fleet_days
          WHERE best_streak > 0 ORDER BY best_streak DESC, day ASC LIMIT 1
        `,
      );
      return {
        today: firstDay(rows) ?? emptyDay(today),
        records: {
          peakWorking: peak === null ? null : { value: peak.peakWorking, day: peak.day },
          workingHours: hours === null ? null : { value: hours.workingHours, day: hours.day },
          bestStreak: streak === null ? null : { value: streak.bestStreak, day: streak.day },
        },
      };
    },
    (effect, today) =>
      effect.pipe(
        Effect.orElseSucceed(() => ({
          today: emptyDay(today),
          records: { peakWorking: null, workingHours: null, bestStreak: null },
        })),
      ),
  );

  return CeoStore.of({ getBrief, putBrief, confirmSettled, confirmedSettles, addToDay, days });
});

export const layer = Layer.effect(CeoStore, make);
