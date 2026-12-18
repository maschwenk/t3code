import { openUserAsks, type FactoryView } from "@t3tools/client-runtime/state/factory";
import {
  FactoryTaskState,
  type FactoryDocument,
  type FactoryProject,
  type FactoryProjectAction,
  type FactoryProjectState,
  type FactoryTask,
  type FactoryTaskAction,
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
    case "cancelled":
      return ["reopen"];
  }
}

/** Reopening needs an approved split: before it, the lead's next split replaces the task. */
export function factoryTaskActions(
  task: FactoryTask,
  project: FactoryProject,
): ReadonlyArray<FactoryTaskAction> {
  if (task.state === "failed" || task.state === "cancelled") {
    return project.splitApprovedAt === null ? [] : ["reopen"];
  }
  return task.state === "done" ? [] : ["cancel"];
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
  | { readonly kind: "reviewing" }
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
    case "approved":
    case "awaiting_merge":
    case "merging":
    case "proving":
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
  awaiting_merge: "needsYou",
  needs_you: "needsYou",
  approved: "shipping",
  merging: "shipping",
  proving: "shipping",
};

/**
 * The factory as the floor draws it. Tasks keep their id across stations so their robots walk;
 * a paused project's tasks wait in the break room with the free worker seats; asks without a
 * task of their own (a split to approve) stand outside the manager's office.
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
  const waitingOnUser = new Set<string>();
  for (const task of [...view.tasks.values()].sort((a, b) => a.ordinal - b.ordinal)) {
    const projectState = view.projects.get(task.projectId)?.state;
    if (projectState === undefined || projectState === "cancelled" || projectState === "done") {
      continue;
    }
    const station = projectState === "paused" ? "idle" : FLOOR_STATION_OF[task.state];
    if (station === undefined) continue;
    const reviewer = station === "reviewing" ? task.reviewerModel?.model : undefined;
    floor[station].push({
      id: task.id,
      title: task.title,
      model: reviewer ?? task.modelRoute?.model,
    });
    if (station === "needsYou") waitingOnUser.add(task.id);
  }
  for (const ask of openUserAsks(view)) {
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
