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
import * as FiberMap from "effect/FiberMap";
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
  ENGINE_ASK_OPTIONS,
  type EngineAction,
  type FactoryProjectView,
  type FactoryPullRequestStatus,
  type FactoryThreadState,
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
  | { readonly kind: "worktree"; readonly baseRef: string | null };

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
    readonly interrupt: (input: {
      readonly key: string;
      readonly threadId: ThreadId;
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

const PULL_REQUEST_STATES: ReadonlySet<FactoryTask["state"]> = new Set([
  "awaiting_checks",
  "awaiting_merge",
  "merging",
]);

const make = Effect.gen(function* () {
  const factory = yield* Factory;
  const threads = yield* FactoryThreads;
  const pullRequests = yield* FactoryPullRequests;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  // Which messages and wake-ups were delivered, so a restart does not send them again.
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

  const sentKeys = (projectId: FactoryProjectId) =>
    sql<{
      readonly key: string;
    }>`SELECT key FROM factory_engine_sent WHERE project_id = ${projectId}`.pipe(
      Effect.map((rows) => new Set(rows.map((row) => row.key))),
      Effect.orDie,
    );
  const record = Effect.fn("FactoryEngine.record")(function* (
    projectId: FactoryProjectId,
    keys: ReadonlyArray<string>,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    for (const key of keys) {
      yield* sql`INSERT OR IGNORE INTO factory_engine_sent (key, project_id, sent_at) VALUES (${key}, ${projectId}, ${at})`.pipe(
        Effect.orDie,
      );
    }
  });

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
    withPullRequests: boolean,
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
      if (task.workerThreadId !== null) threadIds.add(task.workerThreadId);
      if (task.reviewerThreadId !== null) threadIds.add(task.reviewerThreadId);
      if (
        withPullRequests &&
        PULL_REQUEST_STATES.has(task.state) &&
        task.result?.kind === "pull_request"
      ) {
        const status = yield* pullRequests
          .status({ projectId: project.projectId, url: task.result.pullRequestUrl })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Factory could not read a pull request", {
                url: task.result?.kind === "pull_request" ? task.result.pullRequestUrl : null,
                cause: error,
              }).pipe(Effect.as(undefined)),
            ),
          );
        if (status !== undefined) statuses.set(task.id, status);
      }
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
      pullRequests: withPullRequests ? statuses : undefined,
      sent: yield* sentKeys(project.id),
    } satisfies FactoryProjectView;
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
    current: FactorySettings,
  ) {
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
    const threadId = ThreadId.make(`${project.id}:lead`);
    if (project.leadThreadId !== threadId) yield* factory.setLeadThread(project.id, threadId);
    yield* threads.start({
      threadId,
      projectId: project.projectId,
      title: `Lead: ${project.title}`,
      model,
      workspace: { kind: "checkout" },
      prompt: leadPrompt(project, yield* playbook("lead", current)),
    });
  });

  const launchWorker = Effect.fn("FactoryEngine.launchWorker")(function* (
    project: FactoryProject,
    task: FactoryTask,
    worker: { readonly threadId: ThreadId; readonly model: ModelSelection },
    continuation: WorkerContinuation | null,
    current: FactorySettings,
  ) {
    yield* record(project.id, [`back:${task.id}:${task.stateChangedAt}`]);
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
    const atHead = stage === "review" && task.result?.kind === "pull_request";
    yield* threads.start({
      threadId: reviewer.threadId,
      projectId: project.projectId,
      title: `${stage === "review" ? "Review" : "Proof"}: ${task.title}`,
      model: reviewer.model,
      workspace: {
        kind: "worktree",
        baseRef: atHead && task.result?.kind === "pull_request" ? task.result.headSha : null,
      },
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
        return yield* startLead(project, current).pipe(
          failedToStart(project, null, `the lead of ${project.title}`),
        );
      case "StartWorker": {
        const threadId = ThreadId.make(`${action.task.id}:worker:${action.task.attempts + 1}`);
        const started = yield* factory.startAttempt(action.task.id, {
          threadId,
          model: action.model,
        });
        return yield* launchWorker(
          project,
          started.task,
          { threadId, model: action.model },
          action.continuation,
          current,
        ).pipe(failedToStart(project, started.task, `the worker for ${action.task.title}`));
      }
      case "RelaunchWorker": {
        const model = action.attempt.workerModel ?? action.task.modelRoute;
        if (action.attempt.workerThreadId === null || model === null) return;
        return yield* launchWorker(
          project,
          action.task,
          { threadId: action.attempt.workerThreadId, model },
          action.continuation,
          current,
        ).pipe(failedToStart(project, action.task, `the worker for ${action.task.title}`));
      }
      case "StartReviewer": {
        const threadId = ThreadId.make(
          `${action.task.id}:${action.stage}:${action.history.length + 1}`,
        );
        const task = yield* factory.startReview(action.task.id, {
          threadId,
          model: action.model,
        });
        return yield* launchReviewer(
          project,
          task,
          { threadId, model: action.model },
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
      case "Message":
        yield* threads.send({ key: action.key, threadId: action.threadId, text: action.text });
        yield* record(project.id, [action.key]);
        return;
      case "Interrupt":
        for (const threadId of action.threadIds) {
          yield* threads.interrupt({ key: action.key, threadId });
        }
        yield* record(project.id, [action.key]);
        return;
      case "AskUser":
        yield* askUser(project, action.task, action.title, action.body);
        return;
      case "CancelProject":
        yield* record(project.id, [action.key]);
        yield* factory.transitionProject(project.id, "cancelled");
        return;
      case "FinishProject":
        yield* factory.transitionProject(project.id, "done");
        return;
    }
  });

  /** Plans every project once and acts; returns how many actions succeeded and who waits. */
  const round = Effect.fn("FactoryEngine.round")(function* (
    current: FactorySettings,
    withPullRequests: boolean,
  ) {
    const snapshot = yield* factory.snapshot;
    // Cancelled projects stay in for one more look, so their threads are stopped.
    const projects = snapshot.projects.filter((project) => project.state !== "done");
    const waiting: Array<FactoryProjectId> = [];
    // Workers count against the caps across projects; a project's own are counted by its plan.
    const started: Array<FactoryTask> = [];
    let succeeded = 0;
    for (const project of projects) {
      const view = yield* gather(
        project,
        snapshot.tasks.filter((task) => task.projectId === project.id),
        snapshot.asks.filter((ask) => ask.projectId === project.id),
        withPullRequests,
      );
      const elsewhere = [
        ...snapshot.tasks.filter(
          (task) => task.state === "working" && task.projectId !== project.id,
        ),
        ...started,
      ];
      const plan = planProject(view, current, elsewhere);
      for (const action of plan.actions) {
        if (action._tag === "StartWorker") started.push(action.task);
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
    return { succeeded, waiting };
  });

  const pass: FactoryEngine["Service"]["pass"] = (options) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* settings;
        if (!current.enabled) return [];
        // An action's change can call for another (checks pass → start a reviewer), so plan
        // again until nothing more happens.
        let result = yield* round(current, options?.pullRequests === true);
        for (let again = 1; again < MAX_ROUNDS && result.succeeded > 0; again += 1) {
          result = yield* round(current, false);
        }
        return result.waiting;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Factory pass failed", { cause: error }).pipe(Effect.as([])),
        ),
      ),
    );

  const wakeLead: FactoryEngine["Service"]["wakeLead"] = (projectId) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* settings;
        if (!current.enabled) return [];
        const project = yield* factory.getProject(projectId);
        if (project.leadThreadId === null) return [];
        const lead = yield* threadState(project.leadThreadId);
        if (lead.kind !== "live" || lead.running) return [];
        const snapshot = yield* factory.snapshot;
        const view = yield* gather(
          project,
          snapshot.tasks.filter((task) => task.projectId === project.id),
          snapshot.asks.filter((ask) => ask.projectId === project.id),
          false,
        );
        const items = planProject(view, current, []).leadItems;
        if (items.length === 0) return [];
        const model = yield* plannerModel(current, lead.usageLimited);
        yield* threads.send({
          key: `wake:${project.id}:${items.map((entry) => entry.key).join(",")}`,
          threadId: project.leadThreadId,
          text: leadWake(project, items),
          model: model === null || sameModel(model, lead.model) ? undefined : model,
        });
        yield* record(
          project.id,
          items.map((entry) => entry.key),
        );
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
      const deliveries = yield* FiberMap.make<FactoryProjectId>();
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
            Effect.ensuring(poke),
          ),
      );

      yield* factory.events.pipe(
        Stream.runForEach(() => poke),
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
          yield* FiberMap.run(deliveries, projectId, deliver(projectId), { onlyIfMissing: true });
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
