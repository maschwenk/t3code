import {
  canTransitionFactoryProject,
  canTransitionFactoryTask,
  FACTORY_FIXED_ASK_OPTIONS,
  type FactoryAsk,
  FactoryAskId,
  type FactoryAskOption,
  type FactoryAttempt,
  FactoryAttemptId,
  FactoryError,
  type FactoryEvent,
  type FactoryProject,
  FactoryProjectId,
  type FactoryProjectState,
  type FactoryResult,
  FactorySettings,
  type FactoryTask,
  FactoryTaskId,
  type FactoryTaskState,
  type FactoryTaskSummary,
  type FactoryVerdict,
  FactoryVerdictId,
  type FrictionReport,
  FrictionReportId,
  isFactoryTaskTerminal,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { Factory, type FactoryCaller, type FactoryRoleBinding } from "./Factory.ts";
import { workerRoute } from "./factoryRules.ts";
import * as FactoryStore from "./FactoryStore.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Ended projects a client snapshot still carries. */
const SNAPSHOT_ENDED_WITHIN_MS = 7 * DAY_MS;
const SNAPSHOT_FRICTION_LIMIT = 50;
const DEFAULT_FRICTION_LIST_LIMIT = 100;
const EPOCH = "1970-01-01T00:00:00.000Z";

const DEFAULT_FACTORY_SETTINGS = Schema.decodeSync(FactorySettings)({});

/** English labels of the fixed options; clients translate them by key. */
const FIXED_OPTION_LABELS: Record<string, string> = {
  start: "Start",
  start_full_stop: "Start as full stop",
  redo: "Ask the lead to redo the split",
  cancel: "Cancel",
  merge: "Merge",
  hold: "Hold",
  retry: "Retry the proof",
  revert: "Revert",
  investigate: "Let the lead investigate",
  stop: "Stop",
  approve: "Approve",
  deny: "Deny",
};

const fixedOptions = (keys: ReadonlyArray<string>): Array<FactoryAskOption> =>
  keys.map((key) => ({ key, label: FIXED_OPTION_LABELS[key] ?? key }));

const fail = (reason: FactoryError["reason"], detail: string) =>
  Effect.fail(new FactoryError({ reason, detail }));

const summarize = (task: FactoryTask): FactoryTaskSummary => ({
  id: task.id,
  key: task.key,
  title: task.title,
  kind: task.kind,
  state: task.state,
  modelRoute: task.modelRoute?.model ?? null,
  stateReason: task.stateReason,
});

const documentTitle = (location: string): string => {
  const trimmed = location.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const last = trimmed.split(/[/\\]/).pop() ?? trimmed;
  const name = last.replace(/\.[A-Za-z0-9]+$/, "");
  return name.length > 0 ? name : location;
};

const isLiveProject = (project: FactoryProject) =>
  project.state !== "done" && project.state !== "cancelled";

interface IndexEntry {
  readonly threadId: ThreadId;
  readonly binding: FactoryRoleBinding;
}

const indexChanges = (
  event: FactoryEvent,
): ReadonlyArray<readonly [key: string, entry: IndexEntry | null]> => {
  if (event.kind === "project") {
    const project = event.project;
    return [
      [
        `lead:${project.id}`,
        isLiveProject(project) && project.leadThreadId !== null
          ? {
              threadId: project.leadThreadId,
              binding: { role: "lead", projectId: project.id, taskId: null },
            }
          : null,
      ],
    ];
  }
  if (event.kind === "task") {
    const task = event.task;
    const live = !isFactoryTaskTerminal(task.state);
    const entry = (role: "worker" | "reviewer", threadId: ThreadId | null) =>
      live && threadId !== null
        ? { threadId, binding: { role, projectId: task.projectId, taskId: task.id } }
        : null;
    return [
      [`worker:${task.id}`, entry("worker", task.workerThreadId)],
      [`reviewer:${task.id}`, entry("reviewer", task.reviewerThreadId)],
    ];
  }
  return [];
};

const make = Effect.gen(function* () {
  const store = yield* FactoryStore.FactoryStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const events = yield* PubSub.unbounded<FactoryEvent>();
  // One write at a time: every write reads the rows it checks inside its own transaction.
  const lock = yield* Semaphore.make(1);
  const roleIndex = yield* Ref.make(new Map<string, IndexEntry>());

  const settings = serverSettings.getSettings.pipe(
    Effect.map((value) => value.factory),
    Effect.orElseSucceed(() => DEFAULT_FACTORY_SETTINGS),
  );
  const enabled = Effect.map(settings, (value) => value.enabled);
  const requireEnabled = Effect.flatMap(enabled, (on) =>
    on ? Effect.void : Effect.fail(new FactoryError({ reason: "disabled" })),
  );
  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const uuid = random.uuidV4().pipe(Effect.orDie);

  const applyToIndex = (changes: ReadonlyArray<FactoryEvent>) =>
    Ref.update(roleIndex, (index) => {
      const next = new Map(index);
      for (const event of changes) {
        for (const [key, entry] of indexChanges(event)) {
          if (entry === null) next.delete(key);
          else next.set(key, entry);
        }
      }
      return next;
    });

  // Roles of live projects and their tasks, as they stood when the server stopped.
  yield* Effect.gen(function* () {
    const at = yield* now;
    const live = (yield* store.listProjects(at)).filter(isLiveProject);
    const changes: Array<FactoryEvent> = live.map((project) => ({ kind: "project", project }));
    for (const project of live) {
      for (const task of yield* store.listTasks(project.id)) changes.push({ kind: "task", task });
    }
    yield* applyToIndex(changes);
  }).pipe(Effect.orDie);

  /** Runs `body` as one transaction; what it recorded is published only after it commits. */
  const write = <A>(body: (out: Array<FactoryEvent>) => Effect.Effect<A, FactoryError>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const out: Array<FactoryEvent> = [];
        const result = yield* store.withTransaction(body(out));
        yield* applyToIndex(out);
        yield* PubSub.publishAll(events, out);
        return result;
      }),
    );

  const getProjectRow = (id: FactoryProjectId) =>
    Effect.flatMap(store.getProject(id), (found) =>
      Option.isSome(found) ? Effect.succeed(found.value) : fail("not_found", `Project ${id}.`),
    );
  const getTaskRow = (id: FactoryTaskId) =>
    Effect.flatMap(store.getTask(id), (found) =>
      Option.isSome(found) ? Effect.succeed(found.value) : fail("not_found", `Task ${id}.`),
    );
  const getAskRow = (id: FactoryAskId) =>
    Effect.flatMap(store.getAsk(id), (found) =>
      Option.isSome(found) ? Effect.succeed(found.value) : fail("not_found", `Ask ${id}.`),
    );

  const saveProject = (out: Array<FactoryEvent>, project: FactoryProject) =>
    store.putProject(project).pipe(
      Effect.tap(() => Effect.sync(() => out.push({ kind: "project", project }))),
      Effect.as(project),
    );
  const saveTask = (out: Array<FactoryEvent>, task: FactoryTask) =>
    store.putTask(task).pipe(
      Effect.tap(() => Effect.sync(() => out.push({ kind: "task", task }))),
      Effect.as(task),
    );
  const saveAttempt = (out: Array<FactoryEvent>, attempt: FactoryAttempt) =>
    store.putAttempt(attempt).pipe(
      Effect.tap(() => Effect.sync(() => out.push({ kind: "attempt", attempt }))),
      Effect.as(attempt),
    );
  const saveVerdict = (out: Array<FactoryEvent>, verdict: FactoryVerdict) =>
    store.putVerdict(verdict).pipe(
      Effect.tap(() => Effect.sync(() => out.push({ kind: "verdict", verdict }))),
      Effect.as(verdict),
    );
  const saveAsk = (out: Array<FactoryEvent>, ask: FactoryAsk) =>
    store.putAsk(ask).pipe(
      Effect.tap(() => Effect.sync(() => out.push({ kind: "ask", ask }))),
      Effect.as(ask),
    );

  const newAsk = Effect.fn("Factory.newAsk")(function* (
    out: Array<FactoryEvent>,
    fields: Omit<FactoryAsk, "id" | "status" | "answer" | "createdAt" | "updatedAt">,
  ) {
    const at = yield* now;
    return yield* saveAsk(out, {
      ...fields,
      id: FactoryAskId.make(`factory-ask:${yield* uuid}`),
      status: "open",
      answer: null,
      createdAt: at,
      updatedAt: at,
    });
  });

  /** Withdraws the project's open asks that `which` picks. */
  const withdrawOpen = Effect.fn("Factory.withdrawOpen")(function* (
    out: Array<FactoryEvent>,
    projectId: FactoryProjectId,
    which: (ask: FactoryAsk) => boolean,
  ) {
    const at = yield* now;
    for (const ask of yield* store.listAsks(projectId)) {
      if (ask.status === "open" && which(ask)) {
        yield* saveAsk(out, { ...ask, status: "withdrawn", updatedAt: at });
      }
    }
  });

  const routeFor = Effect.fn("Factory.routeFor")(function* (task: FactoryTask) {
    const current = yield* settings;
    return workerRoute(task, current, {
      attempts: yield* store.listAttempts(task.id),
      verdicts: yield* store.listVerdicts(task.id),
    });
  });

  const splitApprovalBody = (tasks: ReadonlyArray<FactoryTask>) =>
    tasks
      .map(
        (task) =>
          `- **${task.title}** (${task.kind}${task.complexity === "complex" ? ", complex" : ""}) → ${task.modelRoute?.model ?? "no model set"}`,
      )
      .join("\n");

  const moveProject = Effect.fn("Factory.moveProject")(function* (
    out: Array<FactoryEvent>,
    project: FactoryProject,
    to: FactoryProjectState,
    patch: Partial<Pick<FactoryProject, "mergeMode" | "splitApprovedAt" | "leadThreadId">> = {},
  ) {
    if (!canTransitionFactoryProject(project.state, to)) {
      return yield* fail(
        "invalid_transition",
        `The project is ${project.state} and cannot become ${to}.`,
      );
    }
    const at = yield* now;
    const next = yield* saveProject(out, { ...project, ...patch, state: to, updatedAt: at });
    if (project.state === "awaiting_split_approval") {
      yield* withdrawOpen(out, project.id, (ask) => ask.kind === "split_approval");
    }
    if (to === "awaiting_split_approval") {
      const proposed = (yield* store.listTasks(project.id)).filter(
        (task) => task.state === "proposed",
      );
      yield* newAsk(out, {
        projectId: project.id,
        taskId: null,
        addressedTo: "user",
        kind: "split_approval",
        title: `Start ${project.title}? ${proposed.length} tasks`,
        body: splitApprovalBody(proposed),
        options: fixedOptions(FACTORY_FIXED_ASK_OPTIONS.split_approval),
        recommended: "start",
        askedBy: { role: "server", threadId: null },
      });
    }
    if (to === "done") yield* withdrawOpen(out, project.id, () => true);
    return next;
  });

  const moveTask = Effect.fn("Factory.moveTask")(function* (
    out: Array<FactoryEvent>,
    task: FactoryTask,
    to: FactoryTaskState,
    options: {
      readonly reason?: string | null;
      readonly patch?: Partial<FactoryTask>;
    } = {},
  ) {
    if (!canTransitionFactoryTask(task.state, to, task.resumeState)) {
      return yield* fail(
        "invalid_transition",
        `The task is ${task.state} and cannot become ${to}.`,
      );
    }
    const result = options.patch?.result ?? task.result;
    const from = task.state === "needs_you" ? task.resumeState : task.state;
    if (to === "done" && (from === "in_review" || from === "approved")) {
      if (result?.kind !== "report") {
        return yield* fail("invalid_transition", "Only a report is done without a merge.");
      }
    }
    if (to === "merging" || to === "awaiting_merge") {
      if (result?.kind !== "pull_request") {
        return yield* fail("invalid_transition", "Only a pull request is merged.");
      }
    }
    if (from === "approved" && (to === "merging" || to === "awaiting_merge")) {
      const project = yield* getProjectRow(task.projectId);
      const wanted = project.mergeMode === "full_send" ? "merging" : "awaiting_merge";
      if (to !== wanted) {
        return yield* fail(
          "invalid_transition",
          `A ${project.mergeMode} project's approved task goes to ${wanted}.`,
        );
      }
    }
    const at = yield* now;
    const next = yield* saveTask(out, {
      ...task,
      ...options.patch,
      state: to,
      resumeState: to === "needs_you" ? from : null,
      stateReason: options.reason ?? null,
      stateChangedAt: at,
      updatedAt: at,
    });
    if (task.state === "awaiting_merge" && to !== "awaiting_merge") {
      yield* withdrawOpen(
        out,
        task.projectId,
        (ask) => ask.taskId === task.id && ask.kind === "merge",
      );
    }
    if (to === "awaiting_merge") {
      yield* newAsk(out, {
        projectId: task.projectId,
        taskId: task.id,
        addressedTo: "user",
        kind: "merge",
        title: `Merge ${task.title}?`,
        body:
          result?.kind === "pull_request"
            ? `Review passed and checks are green.\n\n${result.summary}\n\n${result.pullRequestUrl}`
            : "Review passed and checks are green.",
        options: fixedOptions(FACTORY_FIXED_ASK_OPTIONS.merge),
        recommended: "merge",
        askedBy: { role: "server", threadId: null },
      });
    }
    if (isFactoryTaskTerminal(to)) {
      yield* withdrawOpen(out, task.projectId, (ask) => ask.taskId === task.id);
      yield* endCurrentAttempt(out, task.id, at);
    }
    return next;
  });

  const endCurrentAttempt = Effect.fn("Factory.endCurrentAttempt")(function* (
    out: Array<FactoryEvent>,
    taskId: FactoryTaskId,
    at: string,
  ) {
    const current = (yield* store.listAttempts(taskId)).at(-1);
    if (current !== undefined && current.endedAt === null) {
      yield* saveAttempt(out, { ...current, endedAt: at });
    }
  });

  /** Opens an ask to the user about a task, which waits on it in `needs_you`. */
  const askUser = Effect.fn("Factory.askUser")(function* (
    out: Array<FactoryEvent>,
    ask: FactoryAsk | Omit<FactoryAsk, "id" | "status" | "answer" | "createdAt" | "updatedAt">,
  ) {
    const saved =
      "id" in ask
        ? yield* saveAsk(out, { ...ask, updatedAt: yield* now })
        : yield* newAsk(out, ask);
    if (saved.taskId !== null) {
      const task = yield* getTaskRow(saved.taskId);
      if (isFactoryTaskTerminal(task.state)) {
        return yield* fail("invalid_transition", `The task is ${task.state}.`);
      }
      if (task.state !== "needs_you") yield* moveTask(out, task, "needs_you");
    }
    return saved;
  });

  const roleOf = Effect.fn("Factory.roleOf")(function* (
    caller: FactoryCaller,
    role: FactoryRoleBinding["role"],
  ) {
    const bindings = yield* rolesOf(caller.threadId);
    const binding = bindings.find((entry) => entry.role === role);
    if (binding === undefined) {
      return yield* fail("not_your_role", `Only a factory ${role} thread may do this.`);
    }
    return binding;
  });

  /** The caller's project when it leads it, checked against the saved project. */
  const leadProject = Effect.fn("Factory.leadProject")(function* (
    caller: FactoryCaller,
    projectId?: FactoryProjectId,
  ) {
    const bindings = (yield* rolesOf(caller.threadId)).filter((entry) => entry.role === "lead");
    const binding =
      projectId === undefined
        ? bindings[0]
        : bindings.find((entry) => entry.projectId === projectId);
    if (binding === undefined) {
      return yield* fail("not_your_role", "Only the project's lead thread may do this.");
    }
    const project = yield* getProjectRow(binding.projectId);
    if (project.leadThreadId !== caller.threadId) {
      return yield* fail("not_your_role", "Only the project's lead thread may do this.");
    }
    return project;
  });

  const ledTask = Effect.fn("Factory.ledTask")(function* (
    caller: FactoryCaller,
    taskId: FactoryTaskId,
  ) {
    const task = yield* getTaskRow(taskId);
    yield* leadProject(caller, task.projectId);
    return task;
  });

  const ownTask = Effect.fn("Factory.ownTask")(function* (
    caller: FactoryCaller,
    role: "worker" | "reviewer",
  ) {
    const binding = yield* roleOf(caller, role);
    if (binding.taskId === null) return yield* fail("not_your_role", `No task for this ${role}.`);
    const task = yield* getTaskRow(binding.taskId);
    const holder = role === "worker" ? task.workerThreadId : task.reviewerThreadId;
    if (holder !== caller.threadId) {
      return yield* fail("not_your_role", `This thread is no longer the task's ${role}.`);
    }
    return task;
  });

  const rolesOf: Factory["Service"]["rolesOf"] = (threadId) =>
    Ref.get(roleIndex).pipe(
      Effect.map((index) =>
        [...index.values()]
          .filter((entry) => entry.threadId === threadId)
          .map((entry) => entry.binding),
      ),
    );

  const createProject: Factory["Service"]["createProject"] = Effect.fn("Factory.createProject")(
    function* (input) {
      yield* requireEnabled;
      const id = FactoryProjectId.make(`factory-project:${yield* uuid}`);
      return yield* write((out) =>
        Effect.gen(function* () {
          const at = yield* now;
          return yield* saveProject(out, {
            id,
            title: input.title ?? documentTitle(input.document.location),
            document: input.document,
            projectId: input.projectId,
            state: "splitting",
            mergeMode: "full_send",
            leadThreadId: null,
            splitApprovedAt: null,
            createdAt: at,
            updatedAt: at,
          });
        }),
      );
    },
  );

  const setProjectState: Factory["Service"]["setProjectState"] = Effect.fn(
    "Factory.setProjectState",
  )(function* (input) {
    yield* requireEnabled;
    return yield* write((out) =>
      Effect.gen(function* () {
        const project = yield* getProjectRow(input.projectId);
        switch (input.action) {
          case "pause":
            return yield* moveProject(out, project, "paused");
          case "resume":
            return yield* moveProject(out, project, "running");
          case "cancel":
            return yield* moveProject(out, project, "cancelled");
          case "reopen":
            return yield* moveProject(
              out,
              project,
              project.state === "cancelled" && project.splitApprovedAt === null
                ? "splitting"
                : "running",
            );
        }
      }),
    );
  });

  const setTaskState: Factory["Service"]["setTaskState"] = Effect.fn("Factory.setTaskState")(
    function* (input) {
      yield* requireEnabled;
      return yield* write((out) =>
        Effect.gen(function* () {
          const task = yield* getTaskRow(input.taskId);
          if (input.action === "cancel") {
            return yield* moveTask(out, task, "cancelled", { reason: "Cancelled by the user." });
          }
          return yield* reopenTask(out, task);
        }),
      );
    },
  );

  const reopenTask = Effect.fn("Factory.reopenTask")(function* (
    out: Array<FactoryEvent>,
    task: FactoryTask,
  ) {
    const project = yield* getProjectRow(task.projectId);
    if (project.splitApprovedAt === null) {
      return yield* fail("invalid_transition", "The project's split is not approved yet.");
    }
    return yield* moveTask(out, task, "queued", {
      patch: { modelRoute: yield* routeFor(task), reviewerThreadId: null, reviewerModel: null },
    });
  });

  const answerAsk: Factory["Service"]["answerAsk"] = Effect.fn("Factory.answerAsk")(
    function* (input) {
      yield* requireEnabled;
      return yield* write((out) =>
        Effect.gen(function* () {
          const ask = yield* getAskRow(input.askId);
          if (ask.addressedTo !== "user") {
            return yield* fail("invalid_request", "This question is for the project's lead.");
          }
          if (ask.status !== "open") {
            return yield* fail("invalid_transition", `This ask is ${ask.status}.`);
          }
          const optionKey = input.optionKey ?? null;
          if (optionKey === null && input.text === undefined) {
            return yield* fail("invalid_request", "Pick an option or write an answer.");
          }
          if (optionKey !== null && !ask.options.some((option) => option.key === optionKey)) {
            return yield* fail("invalid_request", `This ask has no option ${optionKey}.`);
          }
          if (optionKey === null && ask.kind !== "decision" && ask.kind !== "question") {
            return yield* fail("invalid_request", "Pick one of this ask's options.");
          }
          const answered = yield* saveAsk(out, {
            ...ask,
            status: "answered",
            answer: { optionKey, text: input.text ?? null, by: "user", at: yield* now },
            updatedAt: yield* now,
          });
          if (ask.kind === "split_approval") yield* applySplitAnswer(out, ask, optionKey);
          if (ask.kind === "merge" && optionKey === "merge" && ask.taskId !== null) {
            const task = yield* getTaskRow(ask.taskId);
            yield* moveTask(out, task, "merging", { reason: "The user approved the merge." });
          }
          return answered;
        }),
      );
    },
  );

  const applySplitAnswer = Effect.fn("Factory.applySplitAnswer")(function* (
    out: Array<FactoryEvent>,
    ask: FactoryAsk,
    optionKey: string | null,
  ) {
    const project = yield* getProjectRow(ask.projectId);
    const proposed = (yield* store.listTasks(project.id)).filter(
      (task) => task.state === "proposed",
    );
    if (optionKey === "start" || optionKey === "start_full_stop") {
      yield* moveProject(out, project, "running", {
        mergeMode: optionKey === "start" ? "full_send" : "full_stop",
        splitApprovedAt: yield* now,
      });
      for (const task of proposed) yield* moveTask(out, task, "queued");
    } else if (optionKey === "redo") {
      yield* moveProject(out, project, "splitting");
      for (const task of proposed) {
        yield* moveTask(out, task, "cancelled", { reason: "The user asked for a new split." });
      }
    } else if (optionKey === "cancel") {
      yield* moveProject(out, project, "cancelled");
    }
  });

  const reopenAsk: Factory["Service"]["reopenAsk"] = Effect.fn("Factory.reopenAsk")(
    function* (input) {
      yield* requireEnabled;
      return yield* write((out) =>
        Effect.gen(function* () {
          const ask = yield* getAskRow(input.askId);
          if (ask.status === "open") return ask;
          const project = yield* getProjectRow(ask.projectId);
          if (!isLiveProject(project)) {
            return yield* fail("invalid_transition", `The project is ${project.state}.`);
          }
          if (ask.kind === "split_approval" && project.state !== "awaiting_split_approval") {
            return yield* fail("invalid_transition", "The split is no longer waiting on you.");
          }
          if (ask.taskId !== null) {
            const task = yield* getTaskRow(ask.taskId);
            if (isFactoryTaskTerminal(task.state)) {
              return yield* fail("invalid_transition", `The task is ${task.state}.`);
            }
            if (ask.kind === "merge" && task.state !== "awaiting_merge") {
              return yield* fail("invalid_transition", "The task no longer awaits a merge.");
            }
          }
          const reopened = { ...ask, status: "open" as const, answer: null };
          if (ask.addressedTo === "user" && ask.kind !== "merge" && ask.taskId !== null) {
            return yield* askUser(out, reopened);
          }
          return yield* saveAsk(out, { ...reopened, updatedAt: yield* now });
        }),
      );
    },
  );

  const taskDetail = Effect.fn("Factory.taskDetail")(function* (task: FactoryTask) {
    return {
      task,
      attempts: yield* store.listAttempts(task.id),
      verdicts: yield* store.listVerdicts(task.id),
      asks: (yield* store.listAsks(task.projectId)).filter((ask) => ask.taskId === task.id),
    };
  });

  const getTask: Factory["Service"]["getTask"] = Effect.fn("Factory.getTask")(function* (input) {
    yield* requireEnabled;
    return yield* taskDetail(yield* getTaskRow(input.taskId));
  });

  const snapshot: Factory["Service"]["snapshot"] = Effect.gen(function* () {
    const at = yield* DateTime.now;
    const projects = yield* store.listProjects(
      DateTime.formatIso(DateTime.subtract(at, { milliseconds: SNAPSHOT_ENDED_WITHIN_MS })),
    );
    const tasks: Array<FactoryTask> = [];
    const asks: Array<FactoryAsk> = [];
    for (const project of projects) {
      tasks.push(...(yield* store.listTasks(project.id)));
      asks.push(...(yield* store.listAsks(project.id)));
    }
    return {
      asOf: DateTime.formatIso(at),
      projects,
      tasks,
      asks,
      friction: yield* store.listFriction(EPOCH, SNAPSHOT_FRICTION_LIMIT),
    };
  }).pipe(Effect.withSpan("Factory.snapshot"));

  const subscribe: Factory["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      yield* requireEnabled;
      // Subscribe before reading so a change between the two is not lost.
      const subscription = yield* PubSub.subscribe(events);
      const first = yield* snapshot;
      return Stream.concat(
        Stream.make({ kind: "snapshot" as const, snapshot: first }),
        Stream.fromSubscription(subscription),
      );
    }),
  );

  const listFriction: Factory["Service"]["listFriction"] = Effect.fn("Factory.listFriction")(
    function* (input) {
      yield* requireEnabled;
      return {
        reports: yield* store.listFriction(input.since, input.limit ?? DEFAULT_FRICTION_LIST_LIMIT),
      };
    },
  );

  const getProject: Factory["Service"]["getProject"] = (projectId) => getProjectRow(projectId);
  const listTasks: Factory["Service"]["listTasks"] = (projectId) => store.listTasks(projectId);

  const setLeadThread: Factory["Service"]["setLeadThread"] = (projectId, threadId) =>
    write((out) =>
      Effect.gen(function* () {
        const project = yield* getProjectRow(projectId);
        return yield* saveProject(out, {
          ...project,
          leadThreadId: threadId,
          updatedAt: yield* now,
        });
      }),
    );

  const transitionProject: Factory["Service"]["transitionProject"] = (projectId, to, options) =>
    write((out) =>
      Effect.gen(function* () {
        const project = yield* getProjectRow(projectId);
        return yield* moveProject(
          out,
          project,
          to,
          options?.mergeMode === undefined ? {} : { mergeMode: options.mergeMode },
        );
      }),
    );

  const transitionTask: Factory["Service"]["transitionTask"] = (taskId, to, options) =>
    write((out) =>
      Effect.gen(function* () {
        const task = yield* getTaskRow(taskId);
        if (to === "queued" && (task.state === "failed" || task.state === "cancelled")) {
          return yield* reopenTask(out, task);
        }
        return yield* moveTask(out, task, to, { reason: options?.reason ?? null });
      }),
    );

  const startAttempt: Factory["Service"]["startAttempt"] = (taskId, worker) =>
    write((out) =>
      Effect.gen(function* () {
        const task = yield* getTaskRow(taskId);
        if (task.state !== "queued" && task.state !== "changes_requested") {
          return yield* fail("invalid_transition", `The task is ${task.state}, not queued.`);
        }
        const at = yield* now;
        yield* endCurrentAttempt(out, task.id, at);
        const attempt = yield* saveAttempt(out, {
          id: FactoryAttemptId.make(`factory-attempt:${yield* uuid}`),
          taskId: task.id,
          number: task.attempts + 1,
          workerThreadId: worker.threadId,
          workerModel: worker.model,
          startedAt: at,
          endedAt: null,
          result: null,
          submittedAt: null,
        });
        const next = yield* moveTask(out, task, "working", {
          patch: {
            attempts: task.attempts + 1,
            workerThreadId: worker.threadId,
            reviewerThreadId: null,
            reviewerModel: null,
            modelRoute: worker.model,
          },
        });
        return { task: next, attempt };
      }),
    );

  const startReview: Factory["Service"]["startReview"] = (taskId, reviewer) =>
    write((out) =>
      Effect.gen(function* () {
        const task = yield* getTaskRow(taskId);
        if (task.state !== "in_review" && task.state !== "proving") {
          return yield* fail("invalid_transition", `The task is ${task.state}, not in review.`);
        }
        return yield* saveTask(out, {
          ...task,
          reviewerThreadId: reviewer.threadId,
          reviewerModel: reviewer.model,
          updatedAt: yield* now,
        });
      }),
    );

  const openAsk: Factory["Service"]["openAsk"] = (input) =>
    write((out) =>
      askUser(out, {
        projectId: input.projectId,
        taskId: input.taskId,
        addressedTo: "user",
        kind: input.kind,
        title: input.title,
        body: input.body,
        options:
          input.kind === "approval"
            ? fixedOptions(FACTORY_FIXED_ASK_OPTIONS.approval)
            : [...input.options],
        recommended: input.recommended,
        askedBy: { role: "server", threadId: null },
      }),
    );

  const withdrawAsk: Factory["Service"]["withdrawAsk"] = (askId) =>
    write((out) =>
      Effect.gen(function* () {
        const ask = yield* getAskRow(askId);
        if (ask.status !== "open") return ask;
        return yield* saveAsk(out, { ...ask, status: "withdrawn", updatedAt: yield* now });
      }),
    );

  const proposeTasks: Factory["Service"]["proposeTasks"] = Effect.fn("Factory.proposeTasks")(
    function* (caller, input) {
      yield* requireEnabled;
      const keys = input.tasks.map((task) => task.key);
      const duplicate = keys.find((key, index) => keys.indexOf(key) !== index);
      if (duplicate !== undefined) {
        return yield* fail("invalid_request", `Two tasks have the key ${duplicate}.`);
      }
      for (const task of input.tasks) {
        const unknown = (task.dependsOn ?? []).find(
          (key) => key === task.key || !keys.includes(key),
        );
        if (unknown !== undefined) {
          return yield* fail(
            "invalid_request",
            `Task ${task.key} depends on ${unknown}, which is not another proposed task.`,
          );
        }
      }
      const current = yield* settings;
      return yield* write((out) =>
        Effect.gen(function* () {
          const project = yield* leadProject(caller);
          if (project.state !== "splitting") {
            return yield* fail(
              "invalid_transition",
              `Tasks are proposed while splitting; the project is ${project.state}.`,
            );
          }
          const existing = yield* store.listTasks(project.id);
          for (const task of existing) {
            if (task.state === "proposed") {
              yield* moveTask(out, task, "cancelled", { reason: "Replaced by a new split." });
            }
          }
          const ordinalBase = existing.length;
          const at = yield* now;
          const created: Array<FactoryTask> = [];
          for (const [index, proposal] of input.tasks.entries()) {
            const base = {
              kind: proposal.kind,
              complexity: proposal.complexity,
            };
            created.push(
              yield* saveTask(out, {
                id: FactoryTaskId.make(`factory-task:${yield* uuid}`),
                projectId: project.id,
                key: proposal.key,
                ordinal: ordinalBase + index,
                title: proposal.title,
                kind: proposal.kind,
                complexity: proposal.complexity,
                brief: proposal.brief,
                dependsOn: proposal.dependsOn ?? [],
                state: "proposed",
                resumeState: null,
                modelRoute: workerRoute(base, current, { attempts: [], verdicts: [] }),
                workerThreadId: null,
                reviewerThreadId: null,
                reviewerModel: null,
                result: null,
                attempts: 0,
                rejections: 0,
                lastProgress: null,
                stateReason: null,
                stateChangedAt: at,
                createdAt: at,
                updatedAt: at,
              }),
            );
          }
          yield* moveProject(out, project, "awaiting_split_approval");
          const ask = out.findLast(
            (event): event is Extract<FactoryEvent, { kind: "ask" }> =>
              event.kind === "ask" &&
              event.ask.kind === "split_approval" &&
              event.ask.status === "open",
          );
          if (ask === undefined) return yield* fail("storage", "The split approval was not saved.");
          return { askId: ask.ask.id, tasks: created.map(summarize) };
        }),
      );
    },
  );

  const leadAnswer: Factory["Service"]["leadAnswer"] = Effect.fn("Factory.leadAnswer")(
    function* (caller, input) {
      yield* requireEnabled;
      return yield* write((out) =>
        Effect.gen(function* () {
          const ask = yield* getAskRow(input.askId);
          yield* leadProject(caller, ask.projectId);
          if (ask.addressedTo !== "lead" || ask.status !== "open") {
            return yield* fail("invalid_transition", "That question is not open for the lead.");
          }
          return yield* saveAsk(out, {
            ...ask,
            status: "answered",
            answer: { optionKey: null, text: input.answer, by: "lead", at: yield* now },
            updatedAt: yield* now,
          });
        }),
      );
    },
  );

  const escalate: Factory["Service"]["escalate"] = Effect.fn("Factory.escalate")(
    function* (caller, input) {
      yield* requireEnabled;
      const options =
        input.kind === "approval"
          ? fixedOptions(FACTORY_FIXED_ASK_OPTIONS.approval)
          : [...(input.options ?? [])];
      if (input.kind === "decision" && (options.length < 2 || options.length > 4)) {
        return yield* fail("invalid_request", "A decision offers two to four options.");
      }
      if (input.recommended !== undefined && !options.some((o) => o.key === input.recommended)) {
        return yield* fail("invalid_request", `No option ${input.recommended} to recommend.`);
      }
      return yield* write((out) =>
        Effect.gen(function* () {
          const fields = {
            addressedTo: "user" as const,
            kind: input.kind,
            title: input.title,
            body: input.body,
            options,
            recommended: input.recommended ?? null,
          };
          if (input.askId !== undefined) {
            const question = yield* getAskRow(input.askId);
            yield* leadProject(caller, question.projectId);
            if (question.addressedTo !== "lead" || question.status !== "open") {
              return yield* fail("invalid_transition", "That question is not open for the lead.");
            }
            return yield* askUser(out, { ...question, ...fields });
          }
          const task = input.taskId === undefined ? null : yield* getTaskRow(input.taskId);
          const project = yield* leadProject(caller, task?.projectId);
          return yield* askUser(out, {
            ...fields,
            projectId: project.id,
            taskId: task?.id ?? null,
            askedBy: { role: "lead", threadId: caller.threadId },
          });
        }),
      );
    },
  );

  const leadSetTaskState: Factory["Service"]["leadSetTaskState"] = Effect.fn(
    "Factory.leadSetTaskState",
  )(function* (caller, input) {
    yield* requireEnabled;
    return yield* write((out) =>
      Effect.gen(function* () {
        const task = yield* ledTask(caller, input.taskId);
        if (input.state === "queued" && (task.state === "failed" || task.state === "cancelled")) {
          return yield* reopenTask(out, task);
        }
        return yield* moveTask(out, task, input.state, { reason: input.note ?? null });
      }),
    );
  });

  const postProgress: Factory["Service"]["postProgress"] = Effect.fn("Factory.postProgress")(
    function* (caller, input) {
      yield* requireEnabled;
      return yield* write((out) =>
        Effect.gen(function* () {
          const task = yield* ownTask(caller, "worker");
          const at = yield* now;
          return yield* saveTask(out, {
            ...task,
            lastProgress: { text: input.note, at },
            updatedAt: at,
          });
        }),
      );
    },
  );

  const askLead: Factory["Service"]["askLead"] = Effect.fn("Factory.askLead")(
    function* (caller, input) {
      yield* requireEnabled;
      return yield* write((out) =>
        Effect.gen(function* () {
          const task = yield* ownTask(caller, "worker");
          return yield* newAsk(out, {
            projectId: task.projectId,
            taskId: task.id,
            addressedTo: "lead",
            kind: "question",
            title: input.question.split("\n", 1)[0]?.slice(0, 160) ?? input.question,
            body: input.question,
            options: [],
            recommended: null,
            askedBy: { role: "worker", threadId: caller.threadId },
          });
        }),
      );
    },
  );

  const submitResult: Factory["Service"]["submitResult"] = Effect.fn("Factory.submitResult")(
    function* (caller, input) {
      yield* requireEnabled;
      const pullRequest = input.pullRequestUrl !== undefined || input.headSha !== undefined;
      if (pullRequest && input.reportPath !== undefined) {
        return yield* fail("invalid_request", "Submit a pull request or a report, not both.");
      }
      if (pullRequest && (input.pullRequestUrl === undefined || input.headSha === undefined)) {
        return yield* fail("invalid_request", "A pull request needs both its URL and head SHA.");
      }
      if (!pullRequest && input.reportPath === undefined) {
        return yield* fail("invalid_request", "Submit a pull request or a report path.");
      }
      const result: FactoryResult =
        input.pullRequestUrl !== undefined && input.headSha !== undefined
          ? {
              kind: "pull_request",
              pullRequestUrl: input.pullRequestUrl,
              headSha: input.headSha,
              summary: input.summary,
            }
          : { kind: "report", summary: input.summary, filePath: input.reportPath ?? "" };
      return yield* write((out) =>
        Effect.gen(function* () {
          const task = yield* ownTask(caller, "worker");
          if (result.kind === "report" && task.kind !== "other") {
            return yield* fail("invalid_request", "Only an investigation task submits a report.");
          }
          if (task.state !== "working") {
            return yield* fail("invalid_transition", `The task is ${task.state}, not working.`);
          }
          const at = yield* now;
          const attempt = (yield* store.listAttempts(task.id)).at(-1);
          if (attempt !== undefined) {
            yield* saveAttempt(out, { ...attempt, result, submittedAt: at });
          }
          return yield* moveTask(
            out,
            task,
            result.kind === "pull_request" ? "awaiting_checks" : "in_review",
            { patch: { result, reviewerThreadId: null, reviewerModel: null } },
          );
        }),
      );
    },
  );

  const recordVerdict: Factory["Service"]["recordVerdict"] = Effect.fn("Factory.recordVerdict")(
    function* (caller, input) {
      yield* requireEnabled;
      const current = yield* settings;
      return yield* write((out) =>
        Effect.gen(function* () {
          const task = yield* ownTask(caller, "reviewer");
          if (task.state !== "in_review" && task.state !== "proving") {
            return yield* fail("invalid_transition", `The task is ${task.state}, not in review.`);
          }
          const stage = task.state === "in_review" ? "review" : "proof";
          const attempt = (yield* store.listAttempts(task.id)).at(-1);
          const verdict = yield* saveVerdict(out, {
            id: FactoryVerdictId.make(`factory-verdict:${yield* uuid}`),
            taskId: task.id,
            attemptId: attempt?.id ?? null,
            stage,
            verdict: input.verdict,
            reasons: input.reasons,
            reviewerThreadId: caller.threadId,
            reviewerModel: task.reviewerModel,
            recordedAt: yield* now,
          });
          const reviewed = { reviewerThreadId: null, reviewerModel: null };
          if (input.verdict === "inconclusive") {
            const next = yield* moveTask(out, task, "review_inconclusive", {
              reason: input.reasons,
              patch: reviewed,
            });
            return { task: next, verdict };
          }
          if (stage === "proof") {
            if (input.verdict === "approve") {
              return { task: yield* moveTask(out, task, "done", { patch: reviewed }), verdict };
            }
            const waiting = yield* moveTask(out, task, "needs_you", {
              reason: input.reasons,
              patch: reviewed,
            });
            yield* newAsk(out, {
              projectId: task.projectId,
              taskId: task.id,
              addressedTo: "user",
              kind: "failed_proof",
              title: `The after-merge proof of ${task.title} failed`,
              body: input.reasons,
              options: fixedOptions(FACTORY_FIXED_ASK_OPTIONS.failed_proof),
              recommended: "investigate",
              askedBy: { role: "reviewer", threadId: caller.threadId },
            });
            return { task: waiting, verdict };
          }
          if (input.verdict === "approve") {
            const to = task.result?.kind === "report" ? "done" : "approved";
            return { task: yield* moveTask(out, task, to, { patch: reviewed }), verdict };
          }
          const rejections = task.rejections + 1;
          if (rejections >= current.maxRejections) {
            const next = yield* moveTask(out, task, "failed", {
              reason: `Reviews asked for changes ${rejections} times. Last: ${input.reasons}`,
              patch: { ...reviewed, rejections },
            });
            return { task: next, verdict };
          }
          const counted = { ...task, rejections };
          const next = yield* moveTask(out, counted, "changes_requested", {
            reason: input.reasons,
            patch: { ...reviewed, rejections, modelRoute: yield* routeFor(counted) },
          });
          return { task: next, verdict };
        }),
      );
    },
  );

  const status: Factory["Service"]["status"] = Effect.fn("Factory.status")(
    function* (caller, input) {
      yield* requireEnabled;
      const bindings = yield* rolesOf(caller.threadId);
      const binding =
        input.taskId === undefined
          ? (bindings.find((entry) => entry.taskId !== null) ?? bindings[0])
          : bindings[0];
      if (binding === undefined) {
        return yield* fail("not_your_role", "This thread holds no factory role.");
      }
      const project = yield* getProjectRow(binding.projectId);
      const tasks = yield* store.listTasks(project.id);
      const focusId = input.taskId ?? binding.taskId;
      const focus = focusId === null ? undefined : tasks.find((task) => task.id === focusId);
      if (input.taskId !== undefined && focus === undefined) {
        return yield* fail("not_found", `Task ${input.taskId} is not in this project.`);
      }
      const asks = yield* store.listAsks(project.id);
      return {
        role: binding.role,
        project,
        tasks: tasks.map(summarize),
        task: focus === undefined ? null : yield* taskDetail(focus),
        openAsks: asks.filter((ask) => ask.status === "open"),
      };
    },
  );

  const reportFriction: Factory["Service"]["reportFriction"] = Effect.fn("Factory.reportFriction")(
    function* (report) {
      yield* requireEnabled;
      const bindings = report.threadId === null ? [] : yield* rolesOf(report.threadId);
      const binding = bindings.find((entry) => entry.taskId !== null) ?? bindings[0];
      const saved: FrictionReport = {
        id: FrictionReportId.make(`friction:${yield* uuid}`),
        threadId: report.threadId,
        factoryProjectId: binding?.projectId ?? null,
        factoryTaskId: binding?.taskId ?? null,
        model: report.model,
        category: report.input.category ?? null,
        description: report.input.description,
        reportedAt: yield* now,
      };
      return yield* write((out) =>
        store.putFriction(saved).pipe(
          Effect.tap(() => Effect.sync(() => out.push({ kind: "friction", report: saved }))),
          Effect.as(saved),
        ),
      );
    },
  );

  return Factory.of({
    enabled,
    createProject,
    setProjectState,
    setTaskState,
    answerAsk,
    reopenAsk,
    getTask,
    snapshot,
    subscribe,
    listFriction,
    events: Stream.fromPubSub(events),
    getProject,
    listTasks,
    setLeadThread,
    transitionProject,
    transitionTask,
    startAttempt,
    startReview,
    openAsk,
    withdrawAsk,
    rolesOf,
    proposeTasks,
    leadAnswer,
    escalate,
    leadSetTaskState,
    postProgress,
    askLead,
    submitResult,
    recordVerdict,
    status,
    reportFriction,
  });
});

/** Needs `FactoryStore`; `layerWithStore` brings its own. */
export const layer = Layer.effect(Factory, make);

export const layerWithStore = layer.pipe(Layer.provide(FactoryStore.layer));
