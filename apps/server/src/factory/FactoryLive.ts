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
  type FactoryProposedTask,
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
import { reviewerRefusal, workerRoute } from "./factoryRules.ts";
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

const askOptions = (
  kind: "decision" | "approval",
  options: ReadonlyArray<FactoryAskOption>,
): Array<FactoryAskOption> =>
  kind === "approval" ? fixedOptions(FACTORY_FIXED_ASK_OPTIONS.approval) : [...options];

const RUNNING: ReadonlyArray<FactoryProjectState> = ["running"];
const PROPOSING: ReadonlyArray<FactoryProjectState> = ["splitting", "running"];
/** Where the lead or the server may still put a question to the user. */
const ASKING: ReadonlyArray<FactoryProjectState> = [
  "splitting",
  "awaiting_split_approval",
  "running",
];
const SENT_BACK_FROM: ReadonlyArray<FactoryTaskState> = [
  "approved",
  "awaiting_merge",
  "merging",
  "awaiting_checks",
  "review_inconclusive",
];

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

const duplicateOf = (keys: ReadonlyArray<string>) =>
  keys.find((key, index) => keys.indexOf(key) !== index);

const isHttpUrl = (value: string) => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "https:" || url.protocol === "http:");
};

const MERGE_SHA = /^[0-9a-f]{7,64}$/i;

const mergedReason = (mergeSha: string, note: string | null) =>
  note === null ? `Merged as ${mergeSha}.` : `Merged as ${mergeSha}. ${note}`;

/** The keys of a dependency loop among `tasks`, first key repeated at the end, or null. */
const dependencyLoop = (
  tasks: ReadonlyArray<Pick<FactoryProposedTask, "key" | "dependsOn">>,
): ReadonlyArray<string> | null => {
  const edges = new Map(tasks.map((task) => [task.key, task.dependsOn ?? []]));
  const finished = new Set<string>();
  const path: Array<string> = [];
  const visit = (key: string): ReadonlyArray<string> | null => {
    if (finished.has(key)) return null;
    const open = path.indexOf(key);
    if (open !== -1) return [...path.slice(open), key];
    path.push(key);
    for (const next of edges.get(key) ?? []) {
      const loop = visit(next);
      if (loop !== null) return loop;
    }
    path.pop();
    finished.add(key);
    return null;
  };
  for (const task of tasks) {
    const loop = visit(task.key);
    if (loop !== null) return loop;
  }
  return null;
};

interface IndexEntry {
  readonly threadId: ThreadId;
  readonly binding: FactoryRoleBinding;
}

/** The roles a project hands out: none once it ends, and none on a task that ended. */
const projectBindings = (
  project: FactoryProject,
  tasks: ReadonlyArray<FactoryTask>,
): ReadonlyArray<IndexEntry> => {
  if (!isLiveProject(project)) return [];
  const entries: Array<IndexEntry> = [];
  if (project.leadThreadId !== null) {
    entries.push({
      threadId: project.leadThreadId,
      binding: { role: "lead", projectId: project.id, taskId: null },
    });
  }
  for (const task of tasks) {
    if (isFactoryTaskTerminal(task.state)) continue;
    for (const [role, threadId] of [
      ["worker", task.workerThreadId],
      ["reviewer", task.reviewerThreadId],
    ] as const) {
      if (threadId !== null) {
        entries.push({ threadId, binding: { role, projectId: project.id, taskId: task.id } });
      }
    }
  }
  return entries;
};

const touchedProjects = (changes: ReadonlyArray<FactoryEvent>) => {
  const ids = new Set<FactoryProjectId>();
  for (const event of changes) {
    if (event.kind === "project") ids.add(event.project.id);
    if (event.kind === "task") ids.add(event.task.projectId);
  }
  return [...ids];
};

/** Attempts and verdicts reach clients through `getTask`; the task event says what changed. */
const isClientEvent = (event: FactoryEvent) => event.kind !== "attempt" && event.kind !== "verdict";

const make = Effect.gen(function* () {
  const store = yield* FactoryStore.FactoryStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const events = yield* PubSub.unbounded<FactoryEvent>();
  // One write at a time: every write reads the rows it checks inside its own transaction.
  const lock = yield* Semaphore.make(1);
  const roleIndex = yield* Ref.make(new Map<FactoryProjectId, ReadonlyArray<IndexEntry>>());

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

  /** The roles of each project in `projectIds`, read from its saved rows. */
  const bindingsOf = Effect.fn("Factory.bindingsOf")(function* (
    projectIds: ReadonlyArray<FactoryProjectId>,
  ) {
    const tasks = yield* store.listTasksOf(projectIds);
    const bindings = new Map<FactoryProjectId, ReadonlyArray<IndexEntry>>();
    for (const id of projectIds) {
      const project = yield* store.getProject(id);
      const own = tasks.filter((task) => task.projectId === id);
      bindings.set(id, Option.isSome(project) ? projectBindings(project.value, own) : []);
    }
    return bindings;
  });

  const applyBindings = (bindings: ReadonlyMap<FactoryProjectId, ReadonlyArray<IndexEntry>>) =>
    Ref.update(roleIndex, (index) => {
      const next = new Map(index);
      for (const [id, entries] of bindings) {
        if (entries.length === 0) next.delete(id);
        else next.set(id, entries);
      }
      return next;
    });

  // Roles of live projects and their tasks, as they stood when the server stopped.
  yield* Effect.gen(function* () {
    const live = (yield* store.listProjects(yield* now)).filter(isLiveProject);
    yield* applyBindings(yield* bindingsOf(live.map((project) => project.id)));
  }).pipe(Effect.orDie);

  /**
   * Runs `body` as one transaction. The roles of every project it touched are re-read before the
   * commit and swapped in after it, then what it recorded is published.
   */
  const write = <A>(body: (out: Array<FactoryEvent>) => Effect.Effect<A, FactoryError>) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const out: Array<FactoryEvent> = [];
        const { result, bindings } = yield* store.withTransaction(
          Effect.gen(function* () {
            const result = yield* body(out);
            return { result, bindings: yield* bindingsOf(touchedProjects(out)) };
          }),
        );
        yield* applyBindings(bindings);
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

  const LIVE_PROJECT_STATES: ReadonlyArray<FactoryProjectState> = [
    "splitting",
    "awaiting_split_approval",
    "running",
    "paused",
  ];
  const requireProjectIn = (project: FactoryProject, allowed: ReadonlyArray<FactoryProjectState>) =>
    allowed.includes(project.state)
      ? Effect.void
      : fail("invalid_transition", `The project is ${project.state}.`);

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

  const openAsksOf = Effect.fn("Factory.openAsksOf")(function* (
    projectId: FactoryProjectId,
    which: (ask: FactoryAsk) => boolean,
  ) {
    return (yield* store.listAsks(projectId)).filter((ask) => ask.status === "open" && which(ask));
  });

  /** Whether the user owes an answer on `task`; until they give it, only they move it on. */
  const waitsOnUser = Effect.fn("Factory.waitsOnUser")(function* (task: FactoryTask) {
    const open = yield* openAsksOf(
      task.projectId,
      (ask) => ask.taskId === task.id && ask.addressedTo === "user",
    );
    return open.length > 0;
  });

  const checkOptions = Effect.fn("Factory.checkOptions")(function* (
    kind: "decision" | "approval",
    options: ReadonlyArray<FactoryAskOption>,
    recommended: string | null,
  ) {
    if (kind === "decision" && (options.length < 2 || options.length > 4)) {
      return yield* fail("invalid_request", "A decision offers two to four options.");
    }
    const duplicate = duplicateOf(options.map((option) => option.key));
    if (duplicate !== undefined) {
      return yield* fail("invalid_request", `Two options have the key ${duplicate}.`);
    }
    if (recommended !== null && !options.some((option) => option.key === recommended)) {
      return yield* fail("invalid_request", `No option ${recommended} to recommend.`);
    }
  });

  const routeFor = Effect.fn("Factory.routeFor")(function* (task: FactoryTask) {
    const current = yield* settings;
    return workerRoute(task, current, {
      attempts: yield* store.listAttempts(task.id),
      verdicts: yield* store.listVerdicts(task.id),
    });
  });

  const splitApprovalBody = (summary: string | null, tasks: ReadonlyArray<FactoryTask>) =>
    [
      summary,
      tasks
        .map(
          (task) =>
            `- **${task.title}** (${task.kind}${task.complexity === "complex" ? ", complex" : ""}) → ${task.modelRoute?.model ?? "no model set"}`,
        )
        .join("\n"),
    ]
      .filter((part) => part !== null && part !== "")
      .join("\n\n");

  const moveProject = Effect.fn("Factory.moveProject")(function* (
    out: Array<FactoryEvent>,
    project: FactoryProject,
    to: FactoryProjectState,
    patch: Partial<
      Pick<FactoryProject, "mergeMode" | "splitApprovedAt" | "leadThreadId" | "splitSummary">
    > = {},
  ) {
    if (!canTransitionFactoryProject(project.state, to)) {
      return yield* fail(
        "invalid_transition",
        `The project is ${project.state} and cannot become ${to}.`,
      );
    }
    if (to === "running" && (patch.splitApprovedAt ?? project.splitApprovedAt) === null) {
      return yield* fail(
        "invalid_transition",
        "A project runs only once the user approves its split.",
      );
    }
    if (to === "splitting" && project.splitApprovedAt !== null) {
      return yield* fail(
        "invalid_transition",
        "The split was approved; reopen the project to run it.",
      );
    }
    const reviving = !isLiveProject(project) && to !== "done" && to !== "cancelled";
    const taken = reviving ? yield* threadsHeldOutside(project.id) : new Set<ThreadId>();
    const lead = patch.leadThreadId === undefined ? project.leadThreadId : patch.leadThreadId;
    const at = yield* now;
    const next = yield* saveProject(out, {
      ...project,
      ...patch,
      ...(lead !== null && taken.has(lead) ? { leadThreadId: null } : {}),
      state: to,
      updatedAt: at,
    });
    if (taken.size > 0) yield* releaseTakenThreads(out, project.id, taken);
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
        body: splitApprovalBody(next.splitSummary ?? null, proposed),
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
      /** Set only by the user's answer on a merge card. */
      readonly userApproved?: boolean;
    } = {},
  ) {
    if (!canTransitionFactoryTask(task.state, to, task.resumeState)) {
      return yield* fail(
        "invalid_transition",
        `The task is ${task.state} and cannot become ${to}.`,
      );
    }
    const result = { ...task, ...options.patch }.result;
    const from = task.state === "needs_you" ? task.resumeState : task.state;
    if (task.state === "needs_you" && !isFactoryTaskTerminal(to) && (yield* waitsOnUser(task))) {
      return yield* fail("invalid_transition", "The task waits on the user's answer.");
    }
    if (task.state === "proposed" && to === "queued") {
      const project = yield* getProjectRow(task.projectId);
      if (project.splitApprovedAt === null) {
        return yield* fail("invalid_transition", "The project's split is not approved yet.");
      }
    }
    if (from === "working" && to === "in_review" && options.patch?.result?.kind !== "report") {
      return yield* fail("invalid_transition", "Only a submitted report goes straight to review.");
    }
    if (from === "review_inconclusive" && (to === "in_review" || to === "proving")) {
      const stage = task.inconclusiveStage ?? null;
      if (stage !== (to === "in_review" ? "review" : "proof")) {
        return yield* fail(
          "invalid_transition",
          `The inconclusive check was ${stage === null ? "not recorded" : `a ${stage}`}; retry that stage.`,
        );
      }
    }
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
    if (from === "awaiting_merge" && to === "merging" && options.userApproved !== true) {
      return yield* fail("invalid_transition", "Only the user's answer on the merge card merges.");
    }
    const mergeSha = options.patch?.mergeSha ?? null;
    if (from === "merging" && to === "proving" && mergeSha === null) {
      return yield* fail("invalid_transition", "Record the merge and its commit with recordMerge.");
    }
    // The proof checker reads the merge commit from the reason, so every proof names it.
    const merged = to === "proving" ? (mergeSha ?? task.mergeSha ?? null) : null;
    const reason = options.reason ?? null;
    // `from` is the state before needs_you, so a failed proof the user hands back stays a proof.
    const inconclusiveStage =
      to === "review_inconclusive"
        ? from === "in_review"
          ? "review"
          : from === "proving"
            ? "proof"
            : (task.inconclusiveStage ?? null)
        : to === "needs_you"
          ? (task.inconclusiveStage ?? null)
          : null;
    const at = yield* now;
    const next = yield* saveTask(out, {
      ...task,
      ...options.patch,
      // A reviewer checks one stage: any move ends its job, and startReview names the next one.
      reviewerThreadId: null,
      reviewerModel: null,
      inconclusiveStage,
      // A queued task waits for a new worker; the old one's thread lets go of it.
      ...(to === "queued" ? { workerThreadId: null } : {}),
      // Rework produces a new pull request, so the last merge no longer describes it.
      ...(to === "working" ? { mergeSha: null } : {}),
      state: to,
      resumeState: to === "needs_you" ? from : null,
      stateReason: merged === null ? reason : mergedReason(merged, reason),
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
    }
    if (task.attempts > 0 && (isFactoryTaskTerminal(to) || to === "queued")) {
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

  /** Threads that hold a role in a live project other than `projectId`. */
  const threadsHeldOutside = (projectId: FactoryProjectId) =>
    Ref.get(roleIndex).pipe(
      Effect.map(
        (index) =>
          new Set(
            [...index.entries()]
              .filter(([id]) => id !== projectId)
              .flatMap(([, entries]) => entries.map((entry) => entry.threadId)),
          ),
      ),
    );

  /**
   * On reopen, lets go of the worker and reviewer threads `taken` by another live project: a
   * working task goes back to the queue, a reviewer is cleared so the scheduler starts another.
   * Another task keeps no worker; the scheduler requeues it if it comes back to `working`.
   */
  const releaseTakenThreads = Effect.fn("Factory.releaseTakenThreads")(function* (
    out: Array<FactoryEvent>,
    projectId: FactoryProjectId,
    taken: ReadonlySet<ThreadId>,
  ) {
    const reason = "Its worker thread now works in another project.";
    for (const task of yield* store.listTasks(projectId)) {
      if (isFactoryTaskTerminal(task.state)) continue;
      const worker = task.workerThreadId !== null && taken.has(task.workerThreadId);
      const reviewer = task.reviewerThreadId !== null && taken.has(task.reviewerThreadId);
      if (worker && (task.state === "working" || task.state === "changes_requested")) {
        yield* moveTask(out, task, "queued", { reason });
      } else if (worker || reviewer) {
        yield* saveTask(out, {
          ...task,
          ...(worker ? { workerThreadId: null } : {}),
          ...(reviewer ? { reviewerThreadId: null, reviewerModel: null } : {}),
          updatedAt: yield* now,
        });
      }
    }
  });

  /** Retires every proposal of a split the user has not approved, so a new split replaces it. */
  const supersede = Effect.fn("Factory.supersede")(function* (
    out: Array<FactoryEvent>,
    tasks: ReadonlyArray<FactoryTask>,
    reason: string,
  ) {
    for (const task of tasks) {
      if (task.superseded === true) continue;
      if (task.state === "proposed") {
        yield* moveTask(out, task, "cancelled", { reason, patch: { superseded: true } });
      } else {
        yield* saveTask(out, { ...task, superseded: true, updatedAt: yield* now });
      }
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

  const rolesOf: Factory["Service"]["rolesOf"] = (threadId) =>
    Ref.get(roleIndex).pipe(
      Effect.map((index) =>
        [...index.values()]
          .flat()
          .filter((entry) => entry.threadId === threadId)
          .map((entry) => entry.binding),
      ),
    );

  /** Refuses a thread that holds a role other than the ones `keep` accepts. */
  const requireNoOtherRole = Effect.fn("Factory.requireNoOtherRole")(function* (
    threadId: ThreadId,
    keep: (binding: FactoryRoleBinding) => boolean,
  ) {
    const other = (yield* rolesOf(threadId)).find((binding) => !keep(binding));
    if (other !== undefined) {
      return yield* fail(
        "invalid_request",
        `Thread ${threadId} is already a factory ${other.role} in ${other.projectId}.`,
      );
    }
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

  /** The caller's project when it leads it and the project is in one of the `allowed` states. */
  const leadProject = Effect.fn("Factory.leadProject")(function* (
    caller: FactoryCaller,
    projectId: FactoryProjectId | undefined,
    allowed: ReadonlyArray<FactoryProjectState>,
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
    yield* requireProjectIn(project, allowed);
    return project;
  });

  /** The caller's own task while its project runs. */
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
    yield* requireProjectIn(yield* getProjectRow(task.projectId), RUNNING);
    return task;
  });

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
            leadStartedAt: null,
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
            yield* requireProjectIn(project, ["paused"]);
            return yield* moveProject(out, project, "running");
          case "cancel":
            return yield* moveProject(out, project, "cancelled");
          case "reopen":
            yield* requireProjectIn(project, ["cancelled"]);
            return yield* moveProject(
              out,
              project,
              project.splitApprovedAt === null ? "splitting" : "running",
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
          // Reopen a cancelled project before changing its tasks; a done one stays as it is.
          yield* requireProjectIn(yield* getProjectRow(task.projectId), LIVE_PROJECT_STATES);
          if (input.action === "cancel") {
            return yield* moveTask(out, task, "cancelled", { reason: "Cancelled by the user." });
          }
          return yield* reopenTask(out, task, null);
        }),
      );
    },
  );

  /**
   * Back to the queue for a fresh worker. The rejection count starts over, while the attempt and
   * verdict history stays, so a task that moved to the stronger model keeps it.
   */
  const reopenTask = Effect.fn("Factory.reopenTask")(function* (
    out: Array<FactoryEvent>,
    task: FactoryTask,
    reason: string | null,
  ) {
    if (task.superseded === true) {
      return yield* fail("invalid_transition", "A later split replaced this proposal.");
    }
    const project = yield* getProjectRow(task.projectId);
    if (project.splitApprovedAt === null) {
      return yield* fail("invalid_transition", "The project's split is not approved yet.");
    }
    yield* requireProjectIn(project, ["running", "paused"]);
    return yield* moveTask(out, task, "queued", {
      reason,
      patch: { modelRoute: yield* routeFor(task), rejections: 0, result: null, mergeSha: null },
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
          yield* requireProjectIn(yield* getProjectRow(ask.projectId), ASKING);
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
            yield* moveTask(out, task, "merging", {
              reason: "The user approved the merge.",
              userApproved: true,
            });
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
    const tasks = yield* store.listTasks(project.id);
    if (optionKey === "start" || optionKey === "start_full_stop") {
      yield* moveProject(out, project, "running", {
        mergeMode: optionKey === "start" ? "full_send" : "full_stop",
        splitApprovedAt: yield* now,
      });
      for (const task of tasks) {
        if (task.state === "proposed") yield* moveTask(out, task, "queued");
      }
    } else if (optionKey === "redo") {
      yield* moveProject(out, project, "splitting");
      yield* supersede(out, tasks, "The user asked for a new split.");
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
          const others = yield* openAsksOf(
            project.id,
            (open) => open.kind === ask.kind && open.taskId === ask.taskId,
          );
          if (ask.kind === "split_approval") {
            yield* requireProjectIn(project, ["awaiting_split_approval"]);
            if (others.length > 0) {
              return yield* fail("invalid_transition", "A newer split is waiting on you.");
            }
          } else {
            yield* requireProjectIn(project, RUNNING);
          }
          if (ask.taskId !== null) {
            const task = yield* getTaskRow(ask.taskId);
            if (isFactoryTaskTerminal(task.state)) {
              return yield* fail("invalid_transition", `The task is ${task.state}.`);
            }
            if (ask.kind === "merge") {
              if (task.state !== "awaiting_merge") {
                return yield* fail("invalid_transition", "The task no longer awaits a merge.");
              }
              if (others.length > 0) {
                return yield* fail("invalid_transition", "Its merge card is already open.");
              }
            }
            const proving =
              task.state === "proving" ||
              (task.state === "needs_you" && task.resumeState === "proving");
            if (ask.kind === "failed_proof" && !proving) {
              return yield* fail("invalid_transition", "The task is no longer being proved.");
            }
            if (ask.kind === "failed_proof" && others.length > 0) {
              return yield* fail("invalid_transition", "A newer failed-proof card is open.");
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

  /** Reads without the lock; callers hold it so no write lands halfway through. */
  const readSnapshot = Effect.gen(function* () {
    const at = yield* DateTime.now;
    const projects = yield* store.listProjects(
      DateTime.formatIso(DateTime.subtract(at, { milliseconds: SNAPSHOT_ENDED_WITHIN_MS })),
    );
    const ids = projects.map((project) => project.id);
    return {
      asOf: DateTime.formatIso(at),
      projects,
      tasks: yield* store.listTasksOf(ids),
      asks: yield* store.listAsksOf(ids),
      friction: yield* store.listFriction(EPOCH, SNAPSHOT_FRICTION_LIMIT),
    };
  }).pipe(Effect.withSpan("Factory.snapshot"));

  const snapshot: Factory["Service"]["snapshot"] = lock.withPermits(1)(readSnapshot);

  const subscribe: Factory["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      yield* requireEnabled;
      // As subscribeBeforeSnapshot does: under the write lock, so every change after the
      // snapshot arrives once and none before it repeats.
      const { latest, subscription } = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const latest = yield* readSnapshot;
          return { latest, subscription: yield* PubSub.subscribe(events) };
        }),
      );
      return Stream.concat(
        Stream.make({ kind: "snapshot" as const, snapshot: latest }),
        Stream.fromSubscription(subscription).pipe(Stream.filter(isClientEvent)),
      );
    }),
  );

  const listFriction: Factory["Service"]["listFriction"] = Effect.fn("Factory.listFriction")(
    function* (input) {
      yield* requireEnabled;
      const since = DateTime.make(input.since);
      if (Option.isNone(since)) {
        return yield* fail("invalid_request", `${input.since} is not a date and time.`);
      }
      return {
        reports: yield* store.listFriction(
          DateTime.formatIso(since.value),
          input.limit ?? DEFAULT_FRICTION_LIST_LIMIT,
        ),
      };
    },
  );

  const getProject: Factory["Service"]["getProject"] = (projectId) => getProjectRow(projectId);
  const listTasks: Factory["Service"]["listTasks"] = (projectId) => store.listTasks(projectId);

  const setLeadThread: Factory["Service"]["setLeadThread"] = (projectId, threadId) =>
    write((out) =>
      Effect.gen(function* () {
        const project = yield* getProjectRow(projectId);
        if (threadId !== null) {
          yield* requireNoOtherRole(
            threadId,
            (binding) => binding.role === "lead" && binding.projectId === projectId,
          );
        }
        return yield* saveProject(out, {
          ...project,
          leadThreadId: threadId,
          ...(threadId === project.leadThreadId ? {} : { leadStartedAt: null }),
          updatedAt: yield* now,
        });
      }),
    );

  const markLeadStarted: Factory["Service"]["markLeadStarted"] = (projectId, threadId) =>
    write((out) =>
      Effect.gen(function* () {
        const project = yield* getProjectRow(projectId);
        if (project.leadThreadId !== threadId || project.leadStartedAt !== null) return project;
        const at = yield* now;
        return yield* saveProject(out, { ...project, leadStartedAt: at, updatedAt: at });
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
          return yield* reopenTask(out, task, options?.reason ?? null);
        }
        return yield* moveTask(out, task, to, { reason: options?.reason ?? null });
      }),
    );

  const recordMerge: Factory["Service"]["recordMerge"] = (taskId, mergeSha) =>
    write((out) =>
      Effect.gen(function* () {
        if (!MERGE_SHA.test(mergeSha)) {
          return yield* fail("invalid_request", `${mergeSha} is not a commit SHA.`);
        }
        const task = yield* getTaskRow(taskId);
        if (task.state !== "merging" && task.state !== "awaiting_merge") {
          return yield* fail("invalid_transition", `The task is ${task.state}, not merging.`);
        }
        // Merging a full-stop PR on GitHub is the user's own answer to its merge card.
        const merging =
          task.state === "awaiting_merge"
            ? yield* moveTask(out, task, "merging", {
                reason: "Merged outside the factory.",
                userApproved: true,
              })
            : task;
        return yield* moveTask(out, merging, "proving", { patch: { mergeSha } });
      }),
    );

  const startAttempt: Factory["Service"]["startAttempt"] = (taskId, worker) =>
    write((out) =>
      Effect.gen(function* () {
        const task = yield* getTaskRow(taskId);
        if (task.state !== "queued" && task.state !== "changes_requested") {
          return yield* fail("invalid_transition", `The task is ${task.state}, not queued.`);
        }
        yield* requireProjectIn(yield* getProjectRow(task.projectId), RUNNING);
        yield* requireNoOtherRole(
          worker.threadId,
          (binding) => binding.role === "worker" && binding.taskId === task.id,
        );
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
        const project = yield* getProjectRow(task.projectId);
        yield* requireProjectIn(project, RUNNING);
        if (
          reviewer.threadId === task.workerThreadId ||
          reviewer.threadId === project.leadThreadId
        ) {
          return yield* fail("invalid_request", "A task's worker or lead never reviews it.");
        }
        yield* requireNoOtherRole(
          reviewer.threadId,
          (binding) => binding.role === "reviewer" && binding.taskId === task.id,
        );
        const author = (yield* store.listAttempts(task.id)).at(-1)?.workerModel?.model ?? null;
        const refusal = reviewerRefusal(author, reviewer.model.model);
        if (refusal !== null) {
          return yield* fail(
            "invalid_request",
            refusal === "gpt_reviewer"
              ? "A GPT model never reviews."
              : `${reviewer.model.model} may not review work by ${author ?? "its own family"}.`,
          );
        }
        return yield* saveTask(out, {
          ...task,
          reviewerThreadId: reviewer.threadId,
          reviewerModel: reviewer.model,
          updatedAt: yield* now,
        });
      }),
    );

  const openAsk: Factory["Service"]["openAsk"] = Effect.fn("Factory.openAsk")(function* (input) {
    const options = askOptions(input.kind, input.options);
    yield* checkOptions(input.kind, options, input.recommended);
    return yield* write((out) =>
      Effect.gen(function* () {
        const project = yield* getProjectRow(input.projectId);
        yield* requireProjectIn(project, ASKING);
        if (input.taskId !== null && (yield* getTaskRow(input.taskId)).projectId !== project.id) {
          return yield* fail("invalid_request", "That task belongs to another project.");
        }
        return yield* askUser(out, {
          projectId: project.id,
          taskId: input.taskId,
          addressedTo: "user",
          kind: input.kind,
          title: input.title,
          body: input.body,
          options,
          recommended: input.recommended,
          askedBy: { role: "server", threadId: null },
        });
      }),
    );
  });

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
      const duplicate = duplicateOf(keys);
      if (duplicate !== undefined) {
        return yield* fail("invalid_request", `Two tasks have the key ${duplicate}.`);
      }
      for (const task of input.tasks) {
        const dependsOn = task.dependsOn ?? [];
        const repeated = duplicateOf(dependsOn);
        if (repeated !== undefined) {
          return yield* fail("invalid_request", `Task ${task.key} lists ${repeated} twice.`);
        }
        if (dependsOn.includes(task.key)) {
          return yield* fail("invalid_request", `Task ${task.key} depends on itself.`);
        }
      }
      const loop = dependencyLoop(input.tasks);
      if (loop !== null) {
        return yield* fail(
          "invalid_request",
          `These tasks wait on each other: ${loop.join(" → ")}.`,
        );
      }
      const current = yield* settings;
      return yield* write((out) =>
        Effect.gen(function* () {
          const project = yield* leadProject(caller, undefined, PROPOSING);
          const running = project.state === "running";
          const existing = yield* store.listTasks(project.id);
          // While splitting, every earlier task is an unapproved proposal this split replaces.
          const kept = new Set(
            running
              ? existing.filter((task) => task.superseded !== true).map((task) => task.key)
              : [],
          );
          const taken = keys.find((key) => kept.has(key));
          if (taken !== undefined) {
            return yield* fail("invalid_request", `The project already has a task ${taken}.`);
          }
          for (const task of input.tasks) {
            const unknown = (task.dependsOn ?? []).find(
              (key) => !keys.includes(key) && !kept.has(key),
            );
            if (unknown !== undefined) {
              return yield* fail(
                "invalid_request",
                `Task ${task.key} depends on ${unknown}, which is not a task of this project.`,
              );
            }
            if (running && task.reason === undefined) {
              return yield* fail(
                "invalid_request",
                `Task ${task.key} needs a reason: say why it is added while the project runs.`,
              );
            }
          }
          if (!running) yield* supersede(out, existing, "Replaced by a new split.");
          const at = yield* now;
          const created: Array<FactoryTask> = [];
          for (const [index, proposal] of input.tasks.entries()) {
            const route = workerRoute(proposal, current, { attempts: [], verdicts: [] });
            created.push(
              yield* saveTask(out, {
                id: FactoryTaskId.make(`factory-task:${yield* uuid}`),
                projectId: project.id,
                key: proposal.key,
                ordinal: existing.length + index,
                title: proposal.title,
                kind: proposal.kind,
                complexity: proposal.complexity,
                brief: proposal.brief,
                dependsOn: proposal.dependsOn ?? [],
                state: running ? "queued" : "proposed",
                resumeState: null,
                modelRoute: route,
                workerThreadId: null,
                reviewerThreadId: null,
                reviewerModel: null,
                result: null,
                attempts: 0,
                rejections: 0,
                lastProgress: null,
                stateReason: null,
                ...(running ? { addedAfterSplit: true, addedReason: proposal.reason ?? null } : {}),
                stateChangedAt: at,
                createdAt: at,
                updatedAt: at,
              }),
            );
          }
          if (running) return { askId: null, tasks: created.map(summarize) };
          yield* moveProject(out, project, "awaiting_split_approval", {
            splitSummary: input.summary ?? null,
          });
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
          yield* leadProject(caller, ask.projectId, RUNNING);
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
      const options = askOptions(input.kind, input.options ?? []);
      yield* checkOptions(input.kind, options, input.recommended ?? null);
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
            yield* leadProject(caller, question.projectId, ASKING);
            if (question.addressedTo !== "lead" || question.status !== "open") {
              return yield* fail("invalid_transition", "That question is not open for the lead.");
            }
            if (input.taskId !== undefined && input.taskId !== question.taskId) {
              return yield* fail("invalid_request", "That question is about another task.");
            }
            return yield* askUser(out, { ...question, ...fields });
          }
          const task = input.taskId === undefined ? null : yield* getTaskRow(input.taskId);
          const project = yield* leadProject(caller, task?.projectId, ASKING);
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

  /**
   * The lead's moves, a short list: send work back with a note, retry an inconclusive check at its
   * own stage, reopen, fail or cancel. What the user decides goes through their answers; what the
   * server decides (merges included) stays in its own methods.
   */
  const leadSetTaskState: Factory["Service"]["leadSetTaskState"] = Effect.fn(
    "Factory.leadSetTaskState",
  )(function* (caller, input) {
    yield* requireEnabled;
    return yield* write((out) =>
      Effect.gen(function* () {
        const task = yield* getTaskRow(input.taskId);
        yield* leadProject(caller, task.projectId, RUNNING);
        if (task.state === "needs_you" && (yield* waitsOnUser(task))) {
          return yield* fail("invalid_transition", "The task waits on the user's answer.");
        }
        const note = input.note ?? null;
        const refuse = (when: string) =>
          fail(
            "invalid_transition",
            `The lead moves a task to ${input.state} only ${when}; this one is ${task.state}.`,
          );
        switch (input.state) {
          case "queued":
            if (task.state !== "failed" && task.state !== "cancelled") {
              return yield* refuse("from failed or cancelled");
            }
            return yield* reopenTask(out, task, note);
          case "proving":
            if (task.state !== "review_inconclusive") {
              return yield* refuse("to retry an inconclusive proof");
            }
            return yield* moveTask(out, task, "proving", { reason: note });
          case "in_review":
            if (task.state !== "review_inconclusive") {
              return yield* refuse("to retry an inconclusive review");
            }
            return yield* moveTask(out, task, "in_review", { reason: note });
          case "working":
            if (!SENT_BACK_FROM.includes(task.state)) {
              return yield* refuse(`from ${SENT_BACK_FROM.join(", ")}`);
            }
            if (note === null) {
              return yield* fail("invalid_request", "Say in note why the work goes back.");
            }
            return yield* moveTask(out, task, "working", { reason: note });
          case "failed":
          case "cancelled":
            return yield* moveTask(out, task, input.state, { reason: note });
        }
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
      if (input.pullRequestUrl !== undefined && !isHttpUrl(input.pullRequestUrl)) {
        return yield* fail("invalid_request", "pullRequestUrl must be an http or https URL.");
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
        tasks: tasks.filter((task) => task.superseded !== true).map(summarize),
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
    markLeadStarted,
    transitionProject,
    transitionTask,
    recordMerge,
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
