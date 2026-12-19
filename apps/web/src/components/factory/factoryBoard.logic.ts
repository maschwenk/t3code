import { openUserAsks, type FactoryView } from "@t3tools/client-runtime/state/factory";
import {
  FactoryTaskState,
  type FactoryAsk,
  type FactoryDocument,
  type FactoryProjectAction,
  type FactoryProjectId,
  type FactoryProjectState,
  type FactoryTask,
  type FactoryTaskAction,
  type FactoryTaskId,
  type FrictionReport,
} from "@t3tools/contracts";
import { parseUrl } from "@t3tools/shared/url";

import type { FloorItem, FloorState } from "../factoryFloor/floorState";

/** What the start dialog sends for the typed location: a web address, else a path on the server. */
export function factoryDocumentFromInput(input: string): FactoryDocument | null {
  const location = input.trim();
  if (location === "") return null;
  return { kind: /^https?:\/\//i.test(location) ? "url" : "file", location };
}

/** Agents write result and document URLs, so only web addresses become links. */
export function httpUrlOrNull(value: string): string | null {
  const url = parseUrl(value);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url.href : null;
}

/** The user's ways out of each project state; the server re-checks every one. */
export function factoryProjectActions(
  state: FactoryProjectState,
): ReadonlyArray<FactoryProjectAction> {
  switch (state) {
    case "splitting":
    case "awaiting_split_approval":
      return ["cancel"];
    case "running":
      return ["pause", "cancel"];
    case "paused":
      return ["resume", "cancel"];
    case "done":
      return [];
    case "cancelled":
      return ["reopen"];
  }
}

/**
 * The server takes task moves only in a live project, and reopens a task only once the split
 * was approved (running or paused): before it, the lead's next split replaces the task.
 */
export function factoryTaskActions(
  task: FactoryTask,
  projectState: FactoryProjectState,
): ReadonlyArray<FactoryTaskAction> {
  if (projectState === "done" || projectState === "cancelled") return [];
  if (task.state === "failed" || task.state === "cancelled") {
    return projectState === "running" || projectState === "paused" ? ["reopen"] : [];
  }
  return task.state === "done" ? [] : ["cancel"];
}

/**
 * The merge card the user held for a task still waiting for its merge. Holding answers the ask,
 * so CTO mode drops it; `factory.reopenAsk` brings it back, which the server takes only while
 * the project runs.
 */
export function heldMergeAsk(
  task: FactoryTask,
  asks: Iterable<FactoryAsk>,
  projectState: FactoryProjectState,
): FactoryAsk | null {
  if (task.state !== "awaiting_merge" || projectState !== "running") return null;
  let latest: FactoryAsk | null = null;
  for (const ask of asks) {
    if (ask.taskId !== task.id || ask.kind !== "merge") continue;
    if (latest === null || ask.createdAt > latest.createdAt) latest = ask;
  }
  return latest?.status === "answered" && latest.answer?.optionKey === "hold" ? latest : null;
}

/**
 * Each project's tasks in split order, without proposals a later split replaced. A project whose
 * tasks are all the same objects as before keeps its previous array, so its section skips the
 * render when another project's task changes.
 */
export function groupTasksByProject(
  tasks: ReadonlyMap<FactoryTaskId, FactoryTask>,
  previous: ReadonlyMap<FactoryProjectId, ReadonlyArray<FactoryTask>>,
): ReadonlyMap<FactoryProjectId, ReadonlyArray<FactoryTask>> {
  const grouped = new Map<FactoryProjectId, FactoryTask[]>();
  for (const task of tasks.values()) {
    if (task.superseded === true) continue;
    const list = grouped.get(task.projectId);
    if (list === undefined) grouped.set(task.projectId, [task]);
    else list.push(task);
  }
  const result = new Map<FactoryProjectId, ReadonlyArray<FactoryTask>>();
  for (const [projectId, list] of grouped) {
    list.sort((a, b) => a.ordinal - b.ordinal);
    const before = previous.get(projectId);
    const unchanged =
      before !== undefined &&
      before.length === list.length &&
      before.every((task, index) => task === list[index]);
    result.set(projectId, unchanged ? before : list);
  }
  return result;
}

/** Non-zero task counts per state, in the order a task moves through them. */
export function factoryTaskStateCounts(
  tasks: ReadonlyArray<FactoryTask>,
): ReadonlyArray<readonly [FactoryTask["state"], number]> {
  const counts = new Map<FactoryTask["state"], number>();
  for (const task of tasks) counts.set(task.state, (counts.get(task.state) ?? 0) + 1);
  return FactoryTaskState.literals.flatMap((state) => {
    const count = counts.get(state);
    return count === undefined ? [] : [[state, count] as const];
  });
}

/** A task stuck on the user is judged by where it stopped. */
const effectiveState = (task: FactoryTask) =>
  task.state === "needs_you" ? (task.resumeState ?? task.state) : task.state;

/** Review starts only once checks are green, so every later state passed them. */
const PAST_CHECKS = new Set<FactoryTask["state"]>([
  "in_review",
  "review_inconclusive",
  "changes_requested",
  "approved",
  "awaiting_merge",
  "merging",
  "proving",
  "done",
]);

/**
 * The pull request's checks as the factory last saw them. Red checks send the task back to
 * `working` with the failing check in `stateReason`, so there is no lasting failed state.
 */
export function factoryTaskChecks(task: FactoryTask): "pending" | "passing" | null {
  if (task.result?.kind !== "pull_request") return null;
  const state = effectiveState(task);
  if (state === "awaiting_checks") return "pending";
  return PAST_CHECKS.has(state) ? "passing" : null;
}

export type FactoryReviewSummary =
  | { readonly kind: "reviewing" | "proving" }
  | { readonly kind: "approved" }
  | { readonly kind: "changes_requested" | "inconclusive"; readonly reasons: string | null };

/**
 * The latest verdict where the task's state settles it. Elsewhere (back with the worker after
 * red checks, a conflict or a rejection) only the task's history tells, which its row loads.
 */
export function factoryTaskReview(task: FactoryTask): FactoryReviewSummary | null {
  switch (effectiveState(task)) {
    case "in_review":
      return { kind: "reviewing" };
    case "review_inconclusive":
      return { kind: "inconclusive", reasons: task.stateReason };
    case "changes_requested":
      return { kind: "changes_requested", reasons: task.stateReason };
    case "proving":
      return { kind: "proving" };
    case "approved":
    case "awaiting_merge":
    case "merging":
    case "done":
      return { kind: "approved" };
    default:
      return null;
  }
}

const FLOOR_STATION_OF: Partial<Record<FactoryTask["state"], keyof FloorState>> = {
  proposed: "queued",
  queued: "queued",
  working: "working",
  awaiting_checks: "working",
  changes_requested: "working",
  in_review: "reviewing",
  review_inconclusive: "reviewing",
  // Outside the manager's office only while its merge card is open; held, it waits at the dock.
  awaiting_merge: "shipping",
  needs_you: "needsYou",
  approved: "shipping",
  merging: "shipping",
  proving: "shipping",
};

/**
 * The factory as the floor draws it. Tasks keep their id across stations so their robots walk;
 * a paused project's unfinished tasks wait in the break room with the free worker seats; open
 * asks to the user stand outside the manager's office, as their task when they have one.
 */
export function factoryFloorState(
  view: FactoryView,
  options: { readonly maxWorkers: number; readonly freeSeatTitle: string },
): FloorState {
  const floor: Record<keyof FloorState, FloorItem[]> = {
    queued: [],
    working: [],
    reviewing: [],
    needsYou: [],
    friction: view.friction.map((report) => ({
      id: report.id,
      title: report.description,
      model: report.model ?? undefined,
    })),
    idle: [],
    shipping: [],
  };
  const openAsks = openUserAsks(view);
  const askedTasks = new Set(openAsks.flatMap((ask) => (ask.taskId === null ? [] : [ask.taskId])));
  const waitingOnUser = new Set<string>();
  for (const task of [...view.tasks.values()].sort((a, b) => a.ordinal - b.ordinal)) {
    const projectState = view.projects.get(task.projectId)?.state;
    if (projectState === undefined || projectState === "cancelled" || projectState === "done") {
      continue;
    }
    const working = FLOOR_STATION_OF[task.state];
    if (working === undefined) continue;
    const station =
      projectState === "paused"
        ? "idle"
        : task.state === "awaiting_merge" && askedTasks.has(task.id)
          ? "needsYou"
          : working;
    const reviewer = station === "reviewing" ? task.reviewerModel?.model : undefined;
    floor[station].push({
      id: task.id,
      title: task.title,
      model: reviewer ?? task.modelRoute?.model,
    });
    if (station === "needsYou") waitingOnUser.add(task.id);
  }
  for (const ask of openAsks) {
    if (ask.taskId !== null && waitingOnUser.has(ask.taskId)) continue;
    floor.needsYou.push({ id: ask.id, title: ask.title });
  }
  const freeSeats = Math.max(0, options.maxWorkers - floor.working.length);
  for (let seat = 0; seat < freeSeats; seat += 1) {
    floor.idle.push({ id: `factory-free-seat:${seat}`, title: options.freeSeatTitle });
  }
  return floor;
}

export interface FrictionGroup {
  readonly key: string;
  /** Newest first. */
  readonly reports: ReadonlyArray<FrictionReport>;
}

/** Reports whose text matches once case, numbers and punctuation are ignored. */
const frictionKey = (description: string) =>
  description
    .toLowerCase()
    .replace(/\d+/g, "#")
    .replace(/[^\p{L}\p{N}#]+/gu, " ")
    .trim();

/** Groups repeated complaints, newest group first, keeping the order reports arrived in. */
export function groupFriction(
  reports: ReadonlyArray<FrictionReport>,
): ReadonlyArray<FrictionGroup> {
  const groups = new Map<string, FrictionReport[]>();
  for (const report of [...reports].sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))) {
    const key = frictionKey(report.description);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [report]);
    else group.push(report);
  }
  return [...groups].map(([key, grouped]) => ({ key, reports: grouped }));
}
