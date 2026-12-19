import {
  FactoryAsk,
  type FactoryAskId,
  FactoryAttempt,
  FactoryError,
  FactoryProject,
  type FactoryProjectId,
  FactoryTask,
  type FactoryTaskId,
  FactoryVerdict,
  FrictionReport,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

const storageError = (cause: unknown) => new FactoryError({ reason: "storage", cause });

const codec = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const json = Schema.fromJsonString(schema);
  return {
    encode: (value: S["Type"]) =>
      Schema.encodeEffect(json)(value).pipe(Effect.mapError(storageError)),
    decode: (text: string) => Schema.decodeEffect(json)(text).pipe(Effect.mapError(storageError)),
  };
};

const projects = codec(FactoryProject);
const tasks = codec(FactoryTask);
const attempts = codec(FactoryAttempt);
const verdicts = codec(FactoryVerdict);
const asks = codec(FactoryAsk);
const friction = codec(FrictionReport);

interface JsonRow {
  readonly json: string;
}

/**
 * Factory rows. Each table keeps the entity as JSON plus the columns its lookups use, so a new
 * optional field needs no schema change. Upserts keep a row's rowid, which orders rows saved in
 * the same millisecond. `withTransaction` runs one write as a unit.
 */
export class FactoryStore extends Context.Service<
  FactoryStore,
  {
    readonly withTransaction: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | FactoryError, R>;
    readonly putProject: (project: FactoryProject) => Effect.Effect<void, FactoryError>;
    readonly getProject: (
      id: FactoryProjectId,
    ) => Effect.Effect<Option.Option<FactoryProject>, FactoryError>;
    /** Projects not done or cancelled, and those that ended after `endedSince`. */
    readonly listProjects: (
      endedSince: string,
    ) => Effect.Effect<ReadonlyArray<FactoryProject>, FactoryError>;
    readonly putTask: (task: FactoryTask) => Effect.Effect<void, FactoryError>;
    readonly getTask: (
      id: FactoryTaskId,
    ) => Effect.Effect<Option.Option<FactoryTask>, FactoryError>;
    readonly listTasks: (
      projectId: FactoryProjectId,
    ) => Effect.Effect<ReadonlyArray<FactoryTask>, FactoryError>;
    /** The tasks of every project in `projectIds`, in one query. */
    readonly listTasksOf: (
      projectIds: ReadonlyArray<FactoryProjectId>,
    ) => Effect.Effect<ReadonlyArray<FactoryTask>, FactoryError>;
    readonly putAttempt: (attempt: FactoryAttempt) => Effect.Effect<void, FactoryError>;
    readonly listAttempts: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<ReadonlyArray<FactoryAttempt>, FactoryError>;
    readonly putVerdict: (verdict: FactoryVerdict) => Effect.Effect<void, FactoryError>;
    readonly listVerdicts: (
      taskId: FactoryTaskId,
    ) => Effect.Effect<ReadonlyArray<FactoryVerdict>, FactoryError>;
    readonly putAsk: (ask: FactoryAsk) => Effect.Effect<void, FactoryError>;
    readonly getAsk: (id: FactoryAskId) => Effect.Effect<Option.Option<FactoryAsk>, FactoryError>;
    readonly listAsks: (
      projectId: FactoryProjectId,
    ) => Effect.Effect<ReadonlyArray<FactoryAsk>, FactoryError>;
    readonly listAsksOf: (
      projectIds: ReadonlyArray<FactoryProjectId>,
    ) => Effect.Effect<ReadonlyArray<FactoryAsk>, FactoryError>;
    readonly putFriction: (report: FrictionReport) => Effect.Effect<void, FactoryError>;
    /** Newest first. */
    readonly listFriction: (
      since: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<FrictionReport>, FactoryError>;
  }
>()("t3/factory/FactoryStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than in a migration: fork migration ids collide with upstream's
  // (see reconcileForkMigration.ts), and only the factory reads these tables.
  yield* Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS factory_projects (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS factory_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        json TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS factory_tasks_project ON factory_tasks (project_id, ordinal)`;
    yield* sql`
      CREATE TABLE IF NOT EXISTS factory_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        number INTEGER NOT NULL,
        json TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS factory_attempts_task ON factory_attempts (task_id, number)`;
    yield* sql`
      CREATE TABLE IF NOT EXISTS factory_verdicts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        json TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS factory_verdicts_task ON factory_verdicts (task_id, recorded_at)`;
    yield* sql`
      CREATE TABLE IF NOT EXISTS factory_asks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        json TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS factory_asks_project ON factory_asks (project_id, created_at)`;
    yield* sql`
      CREATE TABLE IF NOT EXISTS factory_friction (
        id TEXT PRIMARY KEY,
        reported_at TEXT NOT NULL,
        json TEXT NOT NULL
      )
    `;
    yield* sql`CREATE INDEX IF NOT EXISTS factory_friction_time ON factory_friction (reported_at)`;
  }).pipe(Effect.orDie);

  const rows = <A>(
    query: Effect.Effect<ReadonlyArray<JsonRow>, SqlError.SqlError>,
    decode: (text: string) => Effect.Effect<A, FactoryError>,
  ) =>
    query.pipe(
      Effect.mapError(storageError),
      Effect.flatMap((found) => Effect.forEach(found, (row) => decode(row.json))),
    );

  const first = <A>(
    query: Effect.Effect<ReadonlyArray<JsonRow>, SqlError.SqlError>,
    decode: (text: string) => Effect.Effect<A, FactoryError>,
  ) => rows(query, decode).pipe(Effect.map((found) => Option.fromNullishOr(found[0])));

  const run = (statement: Effect.Effect<unknown, SqlError.SqlError>) =>
    statement.pipe(Effect.mapError(storageError), Effect.asVoid);

  const putProject = Effect.fn("FactoryStore.putProject")(function* (project: FactoryProject) {
    const json = yield* projects.encode(project);
    yield* run(sql`
      INSERT INTO factory_projects (id, state, updated_at, json)
      VALUES (${project.id}, ${project.state}, ${project.updatedAt}, ${json})
      ON CONFLICT(id) DO UPDATE SET
        state = excluded.state, updated_at = excluded.updated_at, json = excluded.json
    `);
  });
  const getProject = Effect.fn("FactoryStore.getProject")(function* (id: FactoryProjectId) {
    return yield* first(
      sql<JsonRow>`SELECT json FROM factory_projects WHERE id = ${id}`,
      projects.decode,
    );
  });
  const listProjects = Effect.fn("FactoryStore.listProjects")(function* (endedSince: string) {
    return yield* rows(
      sql<JsonRow>`
        SELECT json FROM factory_projects
        WHERE state NOT IN ('done', 'cancelled') OR updated_at >= ${endedSince}
        ORDER BY updated_at DESC, rowid DESC
      `,
      projects.decode,
    );
  });
  const putTask = Effect.fn("FactoryStore.putTask")(function* (task: FactoryTask) {
    const json = yield* tasks.encode(task);
    yield* run(sql`
      INSERT INTO factory_tasks (id, project_id, ordinal, json)
      VALUES (${task.id}, ${task.projectId}, ${task.ordinal}, ${json})
      ON CONFLICT(id) DO UPDATE SET ordinal = excluded.ordinal, json = excluded.json
    `);
  });
  const getTask = Effect.fn("FactoryStore.getTask")(function* (id: FactoryTaskId) {
    return yield* first(
      sql<JsonRow>`SELECT json FROM factory_tasks WHERE id = ${id}`,
      tasks.decode,
    );
  });
  const listTasks = Effect.fn("FactoryStore.listTasks")(function* (projectId: FactoryProjectId) {
    return yield* rows(
      sql<JsonRow>`
        SELECT json FROM factory_tasks WHERE project_id = ${projectId} ORDER BY ordinal, rowid
      `,
      tasks.decode,
    );
  });
  const listTasksOf = Effect.fn("FactoryStore.listTasksOf")(function* (
    projectIds: ReadonlyArray<FactoryProjectId>,
  ) {
    if (projectIds.length === 0) return [];
    return yield* rows(
      sql<JsonRow>`
        SELECT json FROM factory_tasks WHERE ${sql.in("project_id", projectIds)}
        ORDER BY project_id, ordinal, rowid
      `,
      tasks.decode,
    );
  });
  const putAttempt = Effect.fn("FactoryStore.putAttempt")(function* (attempt: FactoryAttempt) {
    const json = yield* attempts.encode(attempt);
    yield* run(sql`
      INSERT INTO factory_attempts (id, task_id, number, json)
      VALUES (${attempt.id}, ${attempt.taskId}, ${attempt.number}, ${json})
      ON CONFLICT(id) DO UPDATE SET json = excluded.json
    `);
  });
  const listAttempts = Effect.fn("FactoryStore.listAttempts")(function* (taskId: FactoryTaskId) {
    return yield* rows(
      sql<JsonRow>`SELECT json FROM factory_attempts WHERE task_id = ${taskId} ORDER BY number`,
      attempts.decode,
    );
  });
  const putVerdict = Effect.fn("FactoryStore.putVerdict")(function* (verdict: FactoryVerdict) {
    const json = yield* verdicts.encode(verdict);
    yield* run(sql`
      INSERT INTO factory_verdicts (id, task_id, recorded_at, json)
      VALUES (${verdict.id}, ${verdict.taskId}, ${verdict.recordedAt}, ${json})
      ON CONFLICT(id) DO UPDATE SET json = excluded.json
    `);
  });
  const listVerdicts = Effect.fn("FactoryStore.listVerdicts")(function* (taskId: FactoryTaskId) {
    return yield* rows(
      sql<JsonRow>`
        SELECT json FROM factory_verdicts WHERE task_id = ${taskId} ORDER BY recorded_at, rowid
      `,
      verdicts.decode,
    );
  });
  const putAsk = Effect.fn("FactoryStore.putAsk")(function* (ask: FactoryAsk) {
    const json = yield* asks.encode(ask);
    yield* run(sql`
      INSERT INTO factory_asks (id, project_id, created_at, json)
      VALUES (${ask.id}, ${ask.projectId}, ${ask.createdAt}, ${json})
      ON CONFLICT(id) DO UPDATE SET json = excluded.json
    `);
  });
  const getAsk = Effect.fn("FactoryStore.getAsk")(function* (id: FactoryAskId) {
    return yield* first(sql<JsonRow>`SELECT json FROM factory_asks WHERE id = ${id}`, asks.decode);
  });
  const listAsks = Effect.fn("FactoryStore.listAsks")(function* (projectId: FactoryProjectId) {
    return yield* rows(
      sql<JsonRow>`
        SELECT json FROM factory_asks WHERE project_id = ${projectId} ORDER BY created_at, rowid
      `,
      asks.decode,
    );
  });
  const listAsksOf = Effect.fn("FactoryStore.listAsksOf")(function* (
    projectIds: ReadonlyArray<FactoryProjectId>,
  ) {
    if (projectIds.length === 0) return [];
    return yield* rows(
      sql<JsonRow>`
        SELECT json FROM factory_asks WHERE ${sql.in("project_id", projectIds)}
        ORDER BY created_at, rowid
      `,
      asks.decode,
    );
  });
  const putFriction = Effect.fn("FactoryStore.putFriction")(function* (report: FrictionReport) {
    const json = yield* friction.encode(report);
    yield* run(sql`
      INSERT INTO factory_friction (id, reported_at, json)
      VALUES (${report.id}, ${report.reportedAt}, ${json})
      ON CONFLICT(id) DO UPDATE SET json = excluded.json
    `);
  });
  const listFriction = Effect.fn("FactoryStore.listFriction")(function* (
    since: string,
    limit: number,
  ) {
    return yield* rows(
      sql<JsonRow>`
        SELECT json FROM factory_friction WHERE reported_at >= ${since}
        ORDER BY reported_at DESC, rowid DESC LIMIT ${limit}
      `,
      friction.decode,
    );
  });

  // A begin, commit or rollback can fail too; the body's own errors pass through.
  function withTransaction<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return sql
      .withTransaction(effect)
      .pipe(Effect.catchIf(SqlError.isSqlError, (error) => Effect.fail(storageError(error))));
  }

  return FactoryStore.of({
    withTransaction,
    putProject,
    getProject,
    listProjects,
    putTask,
    getTask,
    listTasks,
    listTasksOf,
    putAttempt,
    listAttempts,
    putVerdict,
    listVerdicts,
    putAsk,
    getAsk,
    listAsks,
    listAsksOf,
    putFriction,
    listFriction,
  });
});

export const layer = Layer.effect(FactoryStore, make);
