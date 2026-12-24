import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { NextStepPill } from "@t3tools/contracts/nextSteps";
import type { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NextStepExample } from "@t3tools/provider-core/server/textGeneration";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { NextStepPill as NextStepPillSchema } from "@t3tools/contracts/nextSteps";

import packageJson from "../../package.json" with { type: "json" };

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePills = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(NextStepPillSchema)),
);

/** Offers older than this many hours with nothing recorded count as ignored. */
const IGNORED_AFTER_HOURS = 24;
const TEXT_LIMIT = 2_000;

/** `failed` covers both a model error and running out of time; the client shows no pills either way. */
export type NextStepOfferStatus = "ready" | "failed";

export interface NextStepOfferRecord {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly threadTitle: string;
  readonly createdAt: string;
  readonly status: NextStepOfferStatus;
  readonly pills: ReadonlyArray<NextStepPill>;
  readonly modelSelection: ModelSelection;
  readonly durationMs: number;
  readonly error: string | null;
}

/** What the user did after an offer. `editRatio` is 0 for a pill sent as offered. */
export type NextStepOutcome =
  | {
      readonly kind: "pill";
      readonly pillIndex: number;
      readonly text: string;
      readonly editRatio: number;
    }
  | { readonly kind: "typed"; readonly text: string }
  | { readonly kind: "settled" }
  | { readonly kind: "snoozed" }
  | { readonly kind: "ignored" }
  /** CEO mode only: the card went to the back of the line. */
  | { readonly kind: "skipped" }
  /** CEO mode only: the user opened the thread from its card. */
  | { readonly kind: "opened" };

/** A CEO mode card and what the user did with it, logged beside pill offers as examples. */
export interface CardOutcomeRecord {
  /** One per action: a card can be skipped many times before it is answered. */
  readonly actionId: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly threadTitle: string;
  /** When the card's brief was written. */
  readonly offeredAt: string;
  /** The card's options, as pills, or the question's choices when one was answered. */
  readonly offered: ReadonlyArray<NextStepPill>;
  readonly modelSelection: ModelSelection | null;
  readonly durationMs: number;
  readonly outcome: NextStepOutcome;
  readonly at: string;
}

export interface StoredNextStepOffer {
  readonly runId: RunId;
  readonly status: NextStepOfferStatus;
  readonly pills: ReadonlyArray<NextStepPill>;
  readonly createdAt: string;
  readonly answered: boolean;
}

interface ExampleRow {
  readonly project_id: string;
  readonly thread_title: string;
  readonly created_at: string;
  readonly pills_json: string;
  readonly outcome: string | null;
  readonly outcome_pill_index: number | null;
  readonly outcome_text: string | null;
  readonly outcome_edit_ratio: number | null;
}

const quote = (text: string) => `"${text.replace(/\s+/g, " ").trim().slice(0, 300)}"`;

/** One logged offer as the pill model reads it. */
function describeNextStepExample(row: ExampleRow): NextStepExample | null {
  const pills = Option.getOrElse(decodePills(row.pills_json), () => []);
  if (pills.length === 0) return null;
  const tapped = row.outcome_pill_index === null ? undefined : pills[row.outcome_pill_index];
  let action: string;
  switch (row.outcome) {
    case "pill":
      if (tapped === undefined) return null;
      action =
        (row.outcome_edit_ratio ?? 0) === 0 || row.outcome_text === null
          ? `tapped ${quote(tapped.label)}`
          : `edited ${quote(tapped.label)} and sent ${quote(row.outcome_text)}`;
      break;
    case "typed":
      action = `typed instead: ${quote(row.outcome_text ?? "")}`;
      break;
    case "settled":
      action = "settled the thread instead";
      break;
    case "snoozed":
      action = "snoozed the thread until tomorrow";
      break;
    case "skipped":
      action = "skipped it for later";
      break;
    case "opened":
      action = "opened the thread to read it first";
      break;
    default:
      action = "ignored them";
  }
  return { title: row.thread_title, offered: pills.map((pill) => pill.label), action };
}

export class NextStepOfferLog extends Context.Service<
  NextStepOfferLog,
  {
    readonly record: (offer: NextStepOfferRecord) => Effect.Effect<void>;
    readonly get: (runId: RunId) => Effect.Effect<Option.Option<StoredNextStepOffer>>;
    /** The thread's newest offer with nothing recorded yet, if any. */
    readonly openOffer: (threadId: ThreadId) => Effect.Effect<Option.Option<StoredNextStepOffer>>;
    /** Records the first outcome only; later calls for the same offer do nothing. */
    readonly recordOutcome: (
      runId: RunId,
      outcome: NextStepOutcome,
      at: string,
    ) => Effect.Effect<void>;
    /** Logs a card with its outcome in one row; the same `actionId` is logged once. */
    readonly recordCardOutcome: (card: CardOutcomeRecord) => Effect.Effect<void>;
    /** Recent answered offers, newest first: the project's own, then any project's. */
    readonly examples: (input: {
      readonly projectId: ProjectId | null;
      readonly before: DateTime.Utc;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<NextStepExample>>;
  }
>()("t3/persistence/NextStepOffers/NextStepOfferLog") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than in a migration: fork migration ids collide with upstream's
  // (see reconcileForkMigration.ts), and nothing else reads this table.
  yield* sql`
    CREATE TABLE IF NOT EXISTS next_step_offers (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL,
      pills_json TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      error TEXT,
      outcome TEXT,
      outcome_at TEXT,
      outcome_pill_index INTEGER,
      outcome_text TEXT,
      outcome_edit_ratio REAL,
      server_version TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS next_step_offers_thread_idx
    ON next_step_offers(thread_id, created_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS next_step_offers_project_idx
    ON next_step_offers(project_id, created_at)
  `;

  const toStored = (row: {
    readonly run_id: string;
    readonly status: string;
    readonly pills_json: string;
    readonly created_at: string;
    readonly outcome: string | null;
  }): StoredNextStepOffer => ({
    runId: row.run_id as RunId,
    status: row.status === "ready" ? "ready" : "failed",
    pills: Option.getOrElse(decodePills(row.pills_json), () => []),
    createdAt: row.created_at,
    answered: row.outcome !== null,
  });

  const logFailure = (message: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning(message, { cause }),
    );

  const record: NextStepOfferLog["Service"]["record"] = Effect.fn("NextStepOfferLog.record")(
    function* (offer) {
      const pills = yield* encodeJson(offer.pills);
      const modelSelection = yield* encodeJson(offer.modelSelection);
      yield* sql`
        INSERT OR REPLACE INTO next_step_offers (
          run_id, thread_id, project_id, thread_title, created_at, status, pills_json,
          model_selection_json, duration_ms, error, server_version
        ) VALUES (
          ${offer.runId}, ${offer.threadId}, ${offer.projectId}, ${offer.threadTitle},
          ${offer.createdAt}, ${offer.status}, ${pills}, ${modelSelection}, ${offer.durationMs},
          ${offer.error}, ${packageJson.version}
        )
      `;
    },
    // A lost log row must never stop pills from showing.
    logFailure("next-step offer not recorded"),
  );

  const get: NextStepOfferLog["Service"]["get"] = (runId) =>
    sql<{
      run_id: string;
      status: string;
      pills_json: string;
      created_at: string;
      outcome: string | null;
    }>`
      SELECT run_id, status, pills_json, created_at, outcome
      FROM next_step_offers WHERE run_id = ${runId}
    `.pipe(
      Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), toStored)),
      Effect.orElseSucceed(() => Option.none()),
    );

  const openOffer: NextStepOfferLog["Service"]["openOffer"] = (threadId) =>
    sql<{
      run_id: string;
      status: string;
      pills_json: string;
      created_at: string;
      outcome: string | null;
    }>`
      SELECT run_id, status, pills_json, created_at, outcome
      FROM next_step_offers
      WHERE thread_id = ${threadId} AND outcome IS NULL AND status = 'ready'
      ORDER BY created_at DESC LIMIT 1
    `.pipe(
      Effect.map((rows) => Option.map(Option.fromUndefinedOr(rows[0]), toStored)),
      Effect.orElseSucceed(() => Option.none()),
    );

  const outcomeColumns = (outcome: NextStepOutcome) => ({
    pillIndex: outcome.kind === "pill" ? outcome.pillIndex : null,
    text:
      outcome.kind === "pill" || outcome.kind === "typed"
        ? outcome.text.slice(0, TEXT_LIMIT)
        : null,
    editRatio: outcome.kind === "pill" ? outcome.editRatio : null,
  });

  const recordOutcome: NextStepOfferLog["Service"]["recordOutcome"] = Effect.fn(
    "NextStepOfferLog.recordOutcome",
  )(function* (runId, outcome, at) {
    const { pillIndex, text, editRatio } = outcomeColumns(outcome);
    yield* sql`
        UPDATE next_step_offers
        SET outcome = ${outcome.kind}, outcome_at = ${at}, outcome_pill_index = ${pillIndex},
            outcome_text = ${text}, outcome_edit_ratio = ${editRatio}
        WHERE run_id = ${runId} AND outcome IS NULL
      `;
  }, logFailure("next-step outcome not recorded"));

  // A card row keys `run_id` by its action, not a run: a run can have a pill offer and several
  // card outcomes. It is answered when written, so pill reads (`get`, `openOffer`) never see it.
  const recordCardOutcome: NextStepOfferLog["Service"]["recordCardOutcome"] = Effect.fn(
    "NextStepOfferLog.recordCardOutcome",
  )(function* (card) {
    const pills = yield* encodeJson(card.offered);
    const modelSelection = yield* encodeJson(card.modelSelection);
    const { pillIndex, text, editRatio } = outcomeColumns(card.outcome);
    yield* sql`
      INSERT OR IGNORE INTO next_step_offers (
        run_id, thread_id, project_id, thread_title, created_at, status, pills_json,
        model_selection_json, duration_ms, error, outcome, outcome_at, outcome_pill_index,
        outcome_text, outcome_edit_ratio, server_version
      ) VALUES (
        ${`ceo-card:${card.actionId}`}, ${card.threadId}, ${card.projectId}, ${card.threadTitle},
        ${card.offeredAt}, 'ready', ${pills}, ${modelSelection}, ${card.durationMs}, NULL,
        ${card.outcome.kind}, ${card.at}, ${pillIndex}, ${text}, ${editRatio},
        ${packageJson.version}
      )
    `;
  }, logFailure("CEO mode card outcome not recorded"));

  const examples: NextStepOfferLog["Service"]["examples"] = Effect.fn("NextStepOfferLog.examples")(
    function* (input) {
      const before = DateTime.formatIso(input.before);
      const ignoredBefore = DateTime.formatIso(
        DateTime.subtract(input.before, { hours: IGNORED_AFTER_HOURS }),
      );
      // An offer still waiting on the user teaches nothing until a day has passed.
      const rows = yield* sql<ExampleRow>`
        SELECT project_id, thread_title, created_at, pills_json, outcome, outcome_pill_index,
               outcome_text, outcome_edit_ratio
        FROM next_step_offers
        WHERE status = 'ready' AND created_at < ${before}
          AND (outcome IS NOT NULL OR created_at < ${ignoredBefore})
        ORDER BY (project_id = ${input.projectId ?? ""}) DESC, created_at DESC
        LIMIT ${input.limit * 2}
      `;
      return rows.flatMap((row) => describeNextStepExample(row) ?? []).slice(0, input.limit);
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("next-step examples unavailable", { cause }).pipe(Effect.as([])),
    ),
  );

  return NextStepOfferLog.of({
    record,
    get,
    openOffer,
    recordOutcome,
    recordCardOutcome,
    examples,
  });
});

export const layer = Layer.effect(NextStepOfferLog, make);
