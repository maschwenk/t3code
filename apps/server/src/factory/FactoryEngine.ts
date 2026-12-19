import {
  type FactoryAttempt,
  type FactoryError,
  type FactoryProject,
  type FactoryProjectId,
  FactorySettings,
  type FactoryTask,
  type FactoryVerdict,
  isFactoryTaskTerminal,
  type ModelSelection,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { Factory } from "./Factory.ts";
import {
  backKey,
  ENGINE_ASK_OPTIONS,
  type EngineAction,
  type FactoryProjectView,
  type FactoryPullRequestStatus,
  type FactoryThreadState,
  holdsWorkerSlot,
  launchKey,
  leadLaunchKey,
  type LeadItem,
  planProject,
  type WorkerContinuation,
} from "./factoryPlan.ts";
import { leadPrompt, leadWake, reviewerPrompt, workerPrompt } from "./factoryPrompts.ts";
import { plannerRoute, sameModel } from "./factoryRules.ts";
import { loadPlaybook } from "./playbooks.ts";

export class FactoryEngineError extends Schema.TaggedError<FactoryEngineError>()(
  "FactoryEngineError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Where a started thread works: the project's checkout, or a worktree of its own. */
export type FactoryWorkspace =
  | { readonly kind: "checkout" }
  /** `baseRef` null starts from the repository's default branch. */
  | { readonly kind: "worktree"; readonly baseRef: string | null }
  /** Exactly this commit, fetched when missing; never another one in its place. */
  | { readonly kind: "commit"; readonly sha: string };

/** The threads the engine starts and talks to. The server runs them; tests stand in for them. */
export class FactoryThreads extends Context.Service<
  FactoryThreads,
  {
    /** Starts the thread with `prompt` as its first message. The same id is the same thread. */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly model: ModelSelection;
      readonly workspace: FactoryWorkspace;
      readonly prompt: string;
    }) => Effect.Effect<void, FactoryEngineError>;
    /** Queues a message after the thread's current turn. The same `key` is the same message. */
    readonly send: (input: {
      readonly key: string;
      readonly threadId: ThreadId;
      readonly text: string;
      /** Switches the thread to this model for the turn. */
      readonly model?: ModelSelection | undefined;
    }) => Effect.Effect<void, FactoryEngineError>;
    /** Stops the thread's running turn, if one runs. */
    readonly interrupt: (input: {
      readonly key: string;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, FactoryEngineError>;
    /**
     * Stops the thread, archives it and removes its worktree; its branch too unless `keepBranch`.
     * A thread that is already gone is done.
     */
    readonly retire: (input: {
      readonly threadId: ThreadId;
      readonly keepBranch: boolean;
    }) => Effect.Effect<void, FactoryEngineError>;
    readonly state: (threadId: ThreadId) => Effect.Effect<FactoryThreadState, FactoryEngineError>;
    /** Waits until no turn runs on the thread. */
    readonly waitIdle: (threadId: ThreadId) => Effect.Effect<void, FactoryEngineError>;
    /** Whether the model's provider has used up its usage for now. */
    readonly limited: (model: ModelSelection) => Effect.Effect<boolean>;
  }
>()("t3/factory/FactoryEngine/FactoryThreads") {}

export class FactoryPullRequests extends Context.Service<
  FactoryPullRequests,
  {
    /** Reads the pull request from its host now, not from a cache. */
    readonly status: (input: {
      readonly projectId: ProjectId;
      readonly url: string;
    }) => Effect.Effect<FactoryPullRequestStatus, FactoryEngineError>;
  }
>()("t3/factory/FactoryEngine/FactoryPullRequests") {}

/**
 * Runs factory projects from their stored state: starts leads, workers, reviewers and proof
 * checkers, gates review on checks, and wakes the lead with what needs it. A pass reads the state
 * and acts on it; every action is keyed, so a second pass over the same state does nothing new.
 */
export class FactoryEngine extends Context.Service<
  FactoryEngine,
  {
    /** One pass over every live project. Returns the projects whose lead has wake-ups waiting. */
    readonly pass: (options?: {
      /** Also read pull requests to act on their checks, conflicts and merges. */
      readonly pullRequests?: boolean;
    }) => Effect.Effect<ReadonlyArray<FactoryProjectId>>;
    /** Sends the lead every waiting wake-up in one message, unless a turn is running there. */
    readonly wakeLead: (projectId: FactoryProjectId) => Effect.Effect<ReadonlyArray<LeadItem>>;
  }
>()("t3/factory/FactoryEngine") {}

const DISABLED = { ...Schema.decodeSync(FactorySettings)({}), enabled: false };

/** Rounds one pass may plan while each round's actions call for more. */
const MAX_ROUNDS = 8;
/** Pull requests read at once. */
const PULL_REQUEST_READS = 4;
/** A full-stop pull request waits on the user, so it is read this often instead of every tick. */
const HELD_PULL_REQUEST_INTERVAL_MS = 10 * 60 * 1000;
/** How often records of projects that ended over a week ago are dropped. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const PULL_REQUEST_STATES: ReadonlySet<FactoryTask["state"]> = new Set([
  "awaiting_checks",
  "awaiting_merge",
  "merging",
]);

const WakeItems = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String })),
);
const decodeWakeItems = Schema.decodeUnknownEffect(WakeItems);
const encodeWakeItems = Schema.encodeEffect(WakeItems);

/** A status read for a task in the state it was in when read. */
interface PullRequestReading {
  readonly stateChangedAt: string;
  readonly status: FactoryPullRequestStatus;
}

const make = Effect.gen(function* () {
  const factory = yield* Factory;
  const threads = yield* FactoryThreads;
  const pullRequests = yield* FactoryPullRequests;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  /** When each held pull request was last read, by task id. */
  const heldReads = yield* Ref.make(new Map<string, number>());
  const lastPrune = yield* Ref.make(0);

  // Which messages, stops, launches and cleanups happened, so a restart does not repeat them.
  yield* sql`
    CREATE TABLE IF NOT EXISTS factory_engine_sent (
      key TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      sent_at TEXT NOT NULL
    )
  `.pipe(Effect.orDie);
  yield* sql`CREATE INDEX IF NOT EXISTS factory_engine_sent_project ON factory_engine_sent (project_id)`.pipe(
    Effect.orDie,
  );
  // A lead wake-up being sent: written before the send, so one cut short is sent again as it was.
  yield* sql`
    CREATE TABLE IF NOT EXISTS factory_engine_wake (
      project_id TEXT PRIMARY KEY,
      send_key TEXT NOT NULL,
      text TEXT NOT NULL,
      items TEXT NOT NULL
    )
  `.pipe(Effect.orDie);

  const sentKeys = (projectId: FactoryProjectId) =>
    sql<{
      readonly key: string;
    }>`SELECT key FROM factory_engine_sent WHERE project_id = ${projectId}`.pipe(
      Effect.map((rows) => new Set(rows.map((row) => row.key))),
      Effect.orDie,
    );
  const insertKeys = Effect.fn("FactoryEngine.insertKeys")(function* (
    projectId: FactoryProjectId,
    keys: ReadonlyArray<string>,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    for (const key of keys) {
      yield* sql`INSERT OR IGNORE INTO factory_engine_sent (key, project_id, sent_at) VALUES (${key}, ${projectId}, ${at})`;
    }
  });
  const record = (projectId: FactoryProjectId, keys: ReadonlyArray<string>) =>
    sql.withTransaction(insertKeys(projectId, keys)).pipe(Effect.orDie);

  // Unreadable settings count as the factory being off until they read again.
  const settings = serverSettings.getSettings.pipe(
    Effect.map((value) => value.factory),
    Effect.orElseSucceed(() => DISABLED),
  );
  const playbook = (name: Parameters<typeof loadPlaybook>[0], current: FactorySettings) =>
    loadPlaybook(name, current.playbooksPath).pipe(
      Effect.map((loaded) => loaded.text),
      Effect.provide(services),
    );
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const threadState = (threadId: ThreadId) =>
    threads
      .state(threadId)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Factory could not read a thread", { threadId, cause: error }).pipe(
            Effect.as<FactoryThreadState>({ kind: "missing" }),
          ),
        ),
      );

  const gather = Effect.fn("FactoryEngine.gather")(function* (
    project: FactoryProject,
    tasks: ReadonlyArray<FactoryTask>,
    asks: FactoryProjectView["asks"],
    readings: ReadonlyMap<string, PullRequestReading>,
  ) {
    const attempts = new Map<string, ReadonlyArray<FactoryAttempt>>();
    const verdicts = new Map<string, ReadonlyArray<FactoryVerdict>>();
    const threadIds = new Set<ThreadId>();
    if (project.leadThreadId !== null) threadIds.add(project.leadThreadId);
    const statuses = new Map<string, FactoryPullRequestStatus>();
    for (const task of tasks) {
      if (isFactoryTaskTerminal(task.state) || task.state === "proposed") continue;
      const detail = yield* factory.getTask({ taskId: task.id });
      attempts.set(task.id, detail.attempts);
      verdicts.set(task.id, detail.verdicts);
      // Every attempt's thread, for the branches a pull request may come from.
      for (const attempt of detail.attempts) {
        if (attempt.workerThreadId !== null) threadIds.add(attempt.workerThreadId);
      }
      if (task.workerThreadId !== null) threadIds.add(task.workerThreadId);
      if (task.reviewerThreadId !== null) threadIds.add(task.reviewerThreadId);
      // A reading taken before the task last moved describes a state it left.
      const reading = readings.get(task.id);
      if (reading?.stateChangedAt === task.stateChangedAt) statuses.set(task.id, reading.status);
    }
    const states = new Map<string, FactoryThreadState>();
    for (const threadId of threadIds) states.set(threadId, yield* threadState(threadId));
    return {
      project,
      tasks,
      asks,
      attempts,
      verdicts,
      threads: states,
      pullRequests: statuses,
      sent: yield* sentKeys(project.id),
      now: yield* nowMs,
    } satisfies FactoryProjectView;
  });

  /** Reads the pull requests that are due, outside the lock, a few at a time. */
  const readPullRequests = Effect.fn("FactoryEngine.readPullRequests")(function* () {
    const snapshot = yield* factory.snapshot;
    const projectOf = new Map(
      snapshot.projects
        .filter((project) => project.state === "running")
        .map((project) => [project.id, project]),
    );
    const now = yield* nowMs;
    const held = yield* Ref.get(heldReads);
    const due = snapshot.tasks.filter(
      (task) =>
        projectOf.has(task.projectId) &&
        PULL_REQUEST_STATES.has(task.state) &&
        task.result?.kind === "pull_request" &&
        (task.state !== "awaiting_merge" ||
          now - (held.get(task.id) ?? 0) >= HELD_PULL_REQUEST_INTERVAL_MS),
    );
    const read = yield* Effect.forEach(
      due,
      (task) => {
        const project = projectOf.get(task.projectId);
        if (project === undefined || task.result?.kind !== "pull_request") {
          return Effect.undefined;
        }
        const url = task.result.pullRequestUrl;
        return pullRequests.status({ projectId: project.projectId, url }).pipe(
          Effect.map((status) => [task, status] as const),
          Effect.catch((error) =>
            Effect.logWarning("Factory could not read a pull request", { url, cause: error }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
      },
      { concurrency: PULL_REQUEST_READS },
    );
    const readings = new Map<string, PullRequestReading>();
    const nextHeld = new Map<string, number>();
    for (const task of snapshot.tasks) {
      if (task.state === "awaiting_merge" && held.has(task.id)) {
        nextHeld.set(task.id, held.get(task.id) ?? 0);
      }
    }
    for (const entry of read) {
      if (entry === undefined) continue;
      const [task, status] = entry;
      readings.set(task.id, { stateChangedAt: task.stateChangedAt, status });
      if (task.state === "awaiting_merge") nextHeld.set(task.id, now);
    }
    yield* Ref.set(heldReads, nextHeld);
    return readings;
  });

  const askUser = (
    project: FactoryProject,
    task: FactoryTask | null,
    title: string,
    body: string,
  ) =>
    factory.openAsk({
      projectId: project.id,
      taskId: task?.id ?? null,
      kind: "decision",
      title: title.slice(0, 160),
      body,
      options: ENGINE_ASK_OPTIONS,
      recommended: "retry",
    });

  const failedToStart = (project: FactoryProject, task: FactoryTask | null, what: string) =>
    Effect.catch((error: FactoryEngineError | FactoryError) =>
      Effect.logWarning(`Factory could not start ${what}`, { cause: error }).pipe(
        Effect.andThen(
          askUser(
            project,
            task,
            `Couldn't start ${what}`,
            `${error.message}\n\nRetry starts it again; Cancel ends it.`,
          ),
        ),
        Effect.asVoid,
      ),
    );

  const plannerModel = Effect.fn("FactoryEngine.plannerModel")(function* (
    current: FactorySettings,
    leadLimited: boolean,
  ) {
    const planner = current.plannerModel;
    const limited = leadLimited || (planner !== null && (yield* threads.limited(planner)));
    return plannerRoute(current, limited);
  });

  const startLead = Effect.fn("FactoryEngine.startLead")(function* (
    project: FactoryProject,
    threadId: ThreadId,
    current: FactorySettings,
  ) {
    // Recorded first: a lead id once handed out is never handed out again.
    yield* record(project.id, [leadLaunchKey(threadId)]);
    // Bound before the model check: CTO mode shows a project's cards only once it has a lead thread.
    const bound =
      project.leadThreadId === threadId
        ? project
        : yield* factory.setLeadThread(project.id, threadId);
    const model = yield* plannerModel(current, false);
    if (model === null) {
      yield* askUser(
        project,
        null,
        `No planner model is set for ${project.title}`,
        "Pick a planner model in the agent factory settings, then Retry.",
      );
      return;
    }
    yield* threads.start({
      threadId,
      projectId: project.projectId,
      title: `Lead: ${project.title}`,
      model,
      workspace: { kind: "checkout" },
      prompt: leadPrompt(bound, yield* playbook("lead", current)),
    });
    yield* factory.markLeadStarted(project.id, threadId);
  });

  const launchWorker = Effect.fn("FactoryEngine.launchWorker")(function* (
    project: FactoryProject,
    task: FactoryTask,
    worker: { readonly threadId: ThreadId; readonly model: ModelSelection },
    continuation: WorkerContinuation | null,
    note: string | null,
    current: FactorySettings,
  ) {
    // The new thread's prompt says why the task is back, so no separate message goes out.
    yield* record(project.id, [backKey(task), launchKey(task.id, "worker", worker.threadId)]);
    yield* threads.start({
      threadId: worker.threadId,
      projectId: project.projectId,
      title: task.title,
      model: worker.model,
      workspace: { kind: "worktree", baseRef: continuation?.branch ?? null },
      prompt: workerPrompt({
        project,
        task,
        playbook: yield* playbook(task.kind, current),
        continuation,
        note,
      }),
    });
  });

  const launchReviewer = Effect.fn("FactoryEngine.launchReviewer")(function* (
    project: FactoryProject,
    task: FactoryTask,
    reviewer: { readonly threadId: ThreadId; readonly model: ModelSelection },
    stage: "review" | "proof",
    history: ReadonlyArray<FactoryVerdict>,
    current: FactorySettings,
  ) {
    yield* record(project.id, [launchKey(task.id, "reviewer", reviewer.threadId)]);
    const commit =
      stage === "proof"
        ? (task.mergeSha ?? null)
        : task.result?.kind === "pull_request"
          ? task.result.headSha
          : null;
    yield* threads.start({
      threadId: reviewer.threadId,
      projectId: project.projectId,
      title: `${stage === "review" ? "Review" : "Proof"}: ${task.title}`,
      model: reviewer.model,
      workspace:
        commit === null ? { kind: "worktree", baseRef: null } : { kind: "commit", sha: commit },
      prompt: reviewerPrompt({
        project,
        task,
        stage,
        history,
        playbook: yield* playbook("reviewer", current),
      }),
    });
  });

  const execute = Effect.fn("FactoryEngine.execute")(function* (
    project: FactoryProject,
    action: EngineAction,
    current: FactorySettings,
  ) {
    switch (action._tag) {
      case "StartLead":
        return yield* startLead(project, action.threadId, current).pipe(
          failedToStart(project, null, `the lead of ${project.title}`),
        );
      case "StartWorker": {
        const threadId = ThreadId.make(`${action.task.id}:worker:${action.task.attempts + 1}`);
        // Starting the attempt clears the reason a reopened task came back with, so read it first.
        const note = action.task.state === "queued" ? action.task.stateReason : null;
        const started = yield* factory.startAttempt(action.task.id, {
          threadId,
          model: action.model,
        });
        return yield* launchWorker(
          project,
          started.task,
          { threadId, model: action.model },
          action.continuation,
          note,
          current,
        ).pipe(failedToStart(project, started.task, `the worker for ${action.task.title}`));
      }
      case "RelaunchWorker": {
        const recorded = action.attempt.workerModel ?? action.task.modelRoute;
        if (action.attempt.workerThreadId === null || recorded === null) return;
        // Its thread never ran, so it starts on what the settings name now, options included: the
        // user may have fixed only an option. On another model it is a new attempt, so the attempt
        // names the model that works on it and the reviewer is picked by that model's family.
        const model = action.model ?? recorded;
        if (!sameModel(model, recorded)) {
          yield* factory.transitionTask(action.task.id, "queued", {
            reason: "Its worker never started.",
          });
          const threadId = ThreadId.make(`${action.task.id}:worker:${action.task.attempts + 1}`);
          const started = yield* factory.startAttempt(action.task.id, { threadId, model });
          return yield* launchWorker(
            project,
            started.task,
            { threadId, model },
            action.continuation,
            null,
            current,
          ).pipe(failedToStart(project, started.task, `the worker for ${action.task.title}`));
        }
        return yield* launchWorker(
          project,
          action.task,
          { threadId: action.attempt.workerThreadId, model },
          action.continuation,
          action.task.stateReason,
          current,
        ).pipe(failedToStart(project, action.task, `the worker for ${action.task.title}`));
      }
      case "StartReviewer": {
        const task = yield* factory.startReview(action.task.id, {
          threadId: action.threadId,
          model: action.model,
        });
        return yield* launchReviewer(
          project,
          task,
          { threadId: action.threadId, model: action.model },
          action.stage,
          action.history,
          current,
        ).pipe(failedToStart(project, task, `the reviewer for ${task.title}`));
      }
      case "RelaunchReviewer": {
        const { reviewerThreadId, reviewerModel } = action.task;
        if (reviewerThreadId === null || reviewerModel === null) return;
        return yield* launchReviewer(
          project,
          action.task,
          { threadId: reviewerThreadId, model: reviewerModel },
          action.stage,
          action.history,
          current,
        ).pipe(failedToStart(project, action.task, `the reviewer for ${action.task.title}`));
      }
      case "Move":
        yield* factory.transitionTask(action.task.id, action.to, { reason: action.reason });
        return;
      case "RecordMerge":
        yield* factory.recordMerge(action.task.id, action.mergeSha);
        return;
      case "Message":
        yield* threads.send({ key: action.key, threadId: action.threadId, text: action.text });
        yield* record(project.id, [action.key]);
        return;
      case "Interrupt":
        yield* threads.interrupt({ key: action.key, threadId: action.threadId });
        yield* record(project.id, [action.key]);
        return;
      case "Retire":
        yield* threads.retire({ threadId: action.threadId, keepBranch: action.keepBranch });
        yield* record(project.id, [action.key]);
        return;
      case "AskUser":
        yield* askUser(project, action.task, action.title, action.body);
        return;
      case "CancelProject":
        // Moved first: an answer recorded but not acted on would be lost.
        yield* factory.transitionProject(project.id, "cancelled");
        yield* record(project.id, [action.key]);
        return;
      case "FinishProject":
        yield* factory.transitionProject(project.id, "done");
        return;
    }
  });

  /** Plans every project once and acts; returns how many actions succeeded and who waits. */
  const round = Effect.fn("FactoryEngine.round")(function* (
    current: FactorySettings,
    readings: ReadonlyMap<string, PullRequestReading>,
  ) {
    const snapshot = yield* factory.snapshot;
    // Cancelled projects stay in, so their threads are stopped.
    const projects = snapshot.projects.filter((project) => project.state !== "done");
    const running = new Set(
      projects.filter((project) => project.state === "running").map((project) => project.id),
    );
    const waiting: Array<FactoryProjectId> = [];
    // Workers count against the caps across running projects; a project's own are counted by its
    // plan, and ones this round put to work are added as it goes.
    const started: Array<FactoryTask> = [];
    let succeeded = 0;
    for (const project of projects) {
      const view = yield* gather(
        project,
        snapshot.tasks.filter((task) => task.projectId === project.id),
        snapshot.asks.filter((ask) => ask.projectId === project.id),
        readings,
      );
      const elsewhere = [
        ...snapshot.tasks.filter(
          (task) =>
            task.projectId !== project.id && running.has(task.projectId) && holdsWorkerSlot(task),
        ),
        ...started,
      ];
      const plan = planProject(view, current, elsewhere);
      for (const action of plan.actions) {
        if (action._tag === "StartWorker" || (action._tag === "Move" && action.to === "working")) {
          started.push(action.task);
        }
        const ok = yield* execute(project, action, current).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("Factory action failed", {
              project: project.id,
              action: action._tag,
              cause: error,
            }).pipe(Effect.as(false)),
          ),
        );
        if (ok) succeeded += 1;
      }
      if (plan.leadItems.length > 0) waiting.push(project.id);
    }
    return { succeeded, waiting, projectIds: snapshot.projects.map((project) => project.id) };
  });

  /** Drops the records of projects the snapshot no longer carries: ended over a week ago. */
  const prune = Effect.fn("FactoryEngine.prune")(function* (
    current: ReadonlyArray<FactoryProjectId>,
  ) {
    const now = yield* nowMs;
    if (now - (yield* Ref.get(lastPrune)) < PRUNE_INTERVAL_MS) return;
    yield* Ref.set(lastPrune, now);
    const keep = new Set<string>(current);
    const stored = yield* sql<{
      readonly project_id: string;
    }>`SELECT DISTINCT project_id FROM factory_engine_sent`;
    const ended = stored.map((row) => row.project_id).filter((id) => !keep.has(id));
    yield* sql.withTransaction(
      Effect.forEach(ended, (id) =>
        sql`DELETE FROM factory_engine_sent WHERE project_id = ${id}`.pipe(
          Effect.andThen(sql`DELETE FROM factory_engine_wake WHERE project_id = ${id}`),
        ),
      ),
    );
  });

  const pass: FactoryEngine["Service"]["pass"] = Effect.fn("FactoryEngine.pass")(
    function* (options) {
      const current = yield* settings;
      if (!current.enabled) return [];
      // Hosts are slow; their answers are read before the lock so nothing waits on them.
      const readings =
        options?.pullRequests === true
          ? yield* readPullRequests()
          : new Map<string, PullRequestReading>();
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          // An action's change can call for another (checks pass → start a reviewer), so plan
          // again until nothing more happens.
          let result = yield* round(current, readings);
          for (let again = 1; again < MAX_ROUNDS && result.succeeded > 0; again += 1) {
            result = yield* round(current, readings);
          }
          yield* prune(result.projectIds).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Factory could not prune its records", { cause: error }),
            ),
          );
          return result.waiting;
        }),
      );
    },
    Effect.catch((error) =>
      Effect.logWarning("Factory pass failed", { cause: error }).pipe(Effect.as([])),
    ),
  );

  /** Sends one wake-up written down before it went out, then records what it carried. */
  const sendWake = Effect.fn("FactoryEngine.sendWake")(function* (
    project: FactoryProject,
    lead: Extract<FactoryThreadState, { kind: "live" }>,
    wake: {
      readonly sendKey: string;
      readonly text: string;
      readonly items: ReadonlyArray<LeadItem>;
    },
    current: FactorySettings,
  ) {
    if (project.leadThreadId === null) return;
    const model = yield* plannerModel(current, lead.usageLimited);
    yield* threads.send({
      key: wake.sendKey,
      threadId: project.leadThreadId,
      text: wake.text,
      model: model === null || sameModel(model, lead.model) ? undefined : model,
    });
    yield* sql
      .withTransaction(
        insertKeys(
          project.id,
          wake.items.map((entry) => entry.key),
        ).pipe(
          Effect.andThen(sql`DELETE FROM factory_engine_wake WHERE project_id = ${project.id}`),
        ),
      )
      .pipe(Effect.orDie);
  });

  const wakeLead: FactoryEngine["Service"]["wakeLead"] = (projectId) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* settings;
        if (!current.enabled) return [];
        const snapshot = yield* factory.snapshot;
        const project = snapshot.projects.find((entry) => entry.id === projectId);
        if (
          project === undefined ||
          project.leadThreadId === null ||
          (project.state !== "splitting" && project.state !== "running")
        ) {
          return [];
        }
        const lead = yield* threadState(project.leadThreadId);
        if (lead.kind !== "live" || lead.running) return [];
        const pending = yield* sql<{
          readonly send_key: string;
          readonly text: string;
          readonly items: string;
        }>`SELECT send_key, text, items FROM factory_engine_wake WHERE project_id = ${project.id}`.pipe(
          Effect.orDie,
        );
        const unsent = pending[0];
        if (unsent !== undefined) {
          const items = yield* decodeWakeItems(unsent.items).pipe(Effect.orDie);
          yield* sendWake(
            project,
            lead,
            { sendKey: unsent.send_key, text: unsent.text, items },
            current,
          );
          return items;
        }
        const view = yield* gather(
          project,
          snapshot.tasks.filter((task) => task.projectId === project.id),
          snapshot.asks.filter((ask) => ask.projectId === project.id),
          new Map(),
        );
        const items = planProject(view, current, []).leadItems;
        if (items.length === 0) return [];
        const wake = {
          sendKey: `wake:${project.id}:${items.map((entry) => entry.key).join(",")}`,
          text: leadWake(project, items),
          items,
        };
        yield* sql`INSERT OR REPLACE INTO factory_engine_wake (project_id, send_key, text, items) VALUES (${project.id}, ${wake.sendKey}, ${wake.text}, ${yield* encodeWakeItems(items).pipe(Effect.orDie)})`.pipe(
          Effect.orDie,
        );
        yield* sendWake(project, lead, wake, current);
        return items;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Factory could not wake the lead", { projectId, cause: error }).pipe(
            Effect.as([]),
          ),
        ),
      ),
    );

  return FactoryEngine.of({ pass, wakeLead });
});

/** The engine itself; `layerLoop` runs it. */
export const layer = Layer.effect(FactoryEngine, make);

const LEAD_BATCH_WINDOW = Duration.seconds(5);
const PULL_REQUEST_INTERVAL = Duration.seconds(60);

/**
 * Runs a pass on every factory change, and one reading pull requests at start-up and every
 * `pullRequestInterval`. A lead's wake-ups wait `batchWindow` and then for its turn to end, so
 * what arrives together reaches it as one message.
 */
export const makeLoop = (
  options: {
    /** How long a lead's wake-ups gather before they go out together. */
    readonly batchWindow?: Duration.Duration;
    /** How often pull requests are read for their checks, conflicts and merges. */
    readonly pullRequestInterval?: Duration.Duration;
  } = {},
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const batchWindow = options.batchWindow ?? LEAD_BATCH_WINDOW;
      const pullRequestInterval = options.pullRequestInterval ?? PULL_REQUEST_INTERVAL;
      const engine = yield* FactoryEngine;
      const factory = yield* Factory;
      const threads = yield* FactoryThreads;
      const signal = yield* Queue.dropping<void>(1);
      const pullRequestsDue = yield* Ref.make(true);
      const deliveries = yield* FiberSet.make();
      // Projects with a delivery under way; one leaves the set before it asks for the next pass.
      const delivering = yield* Ref.make(new Set<FactoryProjectId>());
      const poke = Queue.offer(signal, undefined).pipe(Effect.asVoid);

      const deliver = Effect.fn("FactoryEngine.deliver")(
        function* (projectId: FactoryProjectId) {
          yield* Effect.sleep(batchWindow);
          const project = yield* factory.getProject(projectId);
          if (project.leadThreadId !== null) yield* threads.waitIdle(project.leadThreadId);
          yield* engine.wakeLead(projectId);
        },
        (effect, projectId) =>
          effect.pipe(
            Effect.catch((error) =>
              Effect.logWarning("Factory could not deliver a lead wake-up", {
                projectId,
                cause: error,
              }),
            ),
            // Whatever arrived after the batch was read waits for the next pass.
            Effect.ensuring(
              Ref.update(delivering, (set) => {
                const next = new Set(set);
                next.delete(projectId);
                return next;
              }).pipe(Effect.andThen(poke)),
            ),
          ),
      );

      // Friction reports change nothing the engine acts on.
      yield* factory.events.pipe(
        Stream.filter((event) => event.kind !== "friction"),
        Stream.runForEach(() => poke),
        Effect.forkScoped,
      );
      // Switched back on, the factory picks up what waited at once, not at the next tick.
      yield* (yield* ServerSettings.ServerSettingsService).streamChanges.pipe(
        Stream.map((settings) => settings.factory.enabled),
        Stream.changes,
        Stream.runForEach(() => Ref.set(pullRequestsDue, true).pipe(Effect.andThen(poke))),
        Effect.forkScoped,
      );
      yield* Ref.set(pullRequestsDue, true).pipe(
        Effect.andThen(poke),
        Effect.repeat(Schedule.spaced(pullRequestInterval)),
        Effect.delay(pullRequestInterval),
        Effect.forkScoped,
      );
      yield* poke;
      yield* Effect.gen(function* () {
        yield* Queue.take(signal);
        const waiting = yield* engine.pass({
          pullRequests: yield* Ref.getAndSet(pullRequestsDue, false),
        });
        for (const projectId of waiting) {
          const fresh = yield* Ref.modify(delivering, (set) =>
            set.has(projectId) ? [false, set] : [true, new Set([...set, projectId])],
          );
          if (fresh) yield* FiberSet.run(deliveries, deliver(projectId));
        }
      }).pipe(
        // One bad pass must not stop the factory; the next change or tick runs another.
        Effect.catchCause((cause) => Effect.logError("Factory pass died", { cause })),
        Effect.forever,
        Effect.forkScoped,
      );
    }),
  );

export const layerLoop = makeLoop();
