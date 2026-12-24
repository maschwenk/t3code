import type {
  CeoBriefContent,
  CeoLineReason,
  CeoPendingQuestion,
} from "@t3tools/contracts/ceoMode";
import {
  isListedThreadLineage,
  OrchestrationV2AutoSettlementSource,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/** How far back a settle the user did not make can still be too early. */
export const SETTLED_TOO_EARLY_DAYS = 7;
/** Settles the user did not make: an agent's, or an auto-settle rule's. */
const NOT_THE_USERS_SETTLE: ReadonlySet<string> = new Set([
  "agent",
  ...OrchestrationV2AutoSettlementSource.literals,
]);
/** New cards between two older ones, so the backlog drains while fresh work goes first. */
const NEW_CARDS_PER_OLDER = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const millis = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

const isoMillis = (value: string | null | undefined) =>
  value == null ? null : Option.getOrNull(Option.map(DateTime.make(value), DateTime.toEpochMillis));

/**
 * An open question, approval or plan to approve that only the user can move. Settling a thread
 * passes on its plan, so a settled thread waits on nothing but an open question or approval.
 */
export function isWaitingOnUser(shell: OrchestrationV2ThreadShell): boolean {
  if (shell.pendingRuntimeRequest !== null) return true;
  return (
    shell.interactionMode === "plan" &&
    shell.hasActionableProposedPlan &&
    shell.settledOverride !== "settled" &&
    !ACTIVE_STATUSES.has(shell.activityRunStatus ?? shell.status)
  );
}

/**
 * Whether the thread reads as Working, the rule the clients' thread lists use: an active run, or
 * background work it waits on, and nothing waiting on the user.
 */
export function isWorkingShell(shell: OrchestrationV2ThreadShell): boolean {
  if (isWaitingOnUser(shell)) return false;
  const parkedOnBackgroundWork =
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) && shell.status !== "failed";
  if (parkedOnBackgroundWork) return true;
  if (shell.latestRunId === null) return false;
  return ACTIVE_STATUSES.has(shell.activityRunStatus ?? shell.status);
}

/**
 * A top-level thread the user drives on this machine: no subagent, side chat, workflow step or
 * delegated task, and not handed off to another machine, where it runs and takes messages.
 */
export function isUserThread(shell: OrchestrationV2ThreadShell): boolean {
  const handoff = shell.handoff?.state;
  return (
    isListedThreadLineage(shell.lineage) &&
    shell.delegatedFrom == null &&
    shell.workflowRun == null &&
    handoff !== "departing" &&
    handoff !== "departed" &&
    shell.archivedAt === null &&
    shell.deletedAt === null
  );
}

/** The latest run, or the run shown in its place when the latest is a quiet check-in. */
function shownRun(shell: OrchestrationV2ThreadShell): {
  readonly runId: RunId | null;
  readonly completedAtMs: number | null;
} {
  const quiet = shell.quietRun;
  if (quiet != null && quiet.runId === shell.latestRunId) {
    const shown = quiet.shownRun;
    return { runId: shown?.runId ?? null, completedAtMs: isoMillis(shown?.completedAt) };
  }
  return {
    runId: shell.latestRunId,
    completedAtMs: millis(shell.latestRunCompletedAt) ?? millis(shell.updatedAt),
  };
}

/** The thread state a brief describes. A new run, question, plan or settle changes it. */
export function ceoBriefKey(shell: OrchestrationV2ThreadShell): string {
  return [
    shell.latestRunId ?? "none",
    shell.pendingRuntimeRequest?.id ?? "-",
    shell.hasActionableProposedPlan ? "plan" : "-",
    shell.settledOverride === "settled" ? "settled" : "active",
  ].join("|");
}

export interface StalledThread {
  readonly shell: OrchestrationV2ThreadShell;
  readonly reason: CeoLineReason;
  readonly sinceMs: number;
  readonly runId: RunId | null;
  readonly briefKey: string;
}

/**
 * Why the thread is stalled, or null when it is not: hidden while running, snoozed until it wakes,
 * resuming on its own after a usage limit, or when its latest run was a quiet check-in with
 * nothing unseen before it. `settledTooEarly` says whether the quick check flagged a settled one.
 */
export function stalledThread(
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  settledTooEarly: boolean,
): StalledThread | null {
  if (!isUserThread(shell) || shell.latestRunId === null) return null;
  const snoozedUntil = millis(shell.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return null;
  const briefKey = ceoBriefKey(shell);
  if (isWaitingOnUser(shell)) {
    return {
      shell,
      reason: "waiting",
      sinceMs:
        millis(shell.pendingRuntimeRequest?.createdAt) ??
        millis(shell.latestRunCompletedAt) ??
        millis(shell.updatedAt) ??
        nowMs,
      runId: shell.latestRunId,
      briefKey,
    };
  }
  if (isWorkingShell(shell)) return null;
  if (shell.settledOverride === "settled") {
    // Dated by its work, not the settle, so a batch of settles can't jump ahead of fresh work.
    return settledTooEarly
      ? {
          shell,
          reason: "settled_too_early",
          sinceMs: shownRun(shell).completedAtMs ?? millis(shell.updatedAt) ?? nowMs,
          runId: shell.latestRunId,
          briefKey,
        }
      : null;
  }
  if (shell.limitRecovery?.autoResume === true) return null;
  const shown = shownRun(shell);
  const visitedAt = millis(shell.lastVisitedAt);
  const unseen =
    shown.completedAtMs !== null && (visitedAt === null || shown.completedAtMs > visitedAt);
  const quietLatest = shell.quietRun != null && shell.quietRun.runId === shell.latestRunId;
  if (quietLatest && !unseen) return null;
  return {
    shell,
    reason: unseen ? "finished" : "idle",
    sinceMs: shown.completedAtMs ?? millis(shell.updatedAt) ?? nowMs,
    runId: shell.latestRunId,
    briefKey,
  };
}

/**
 * Newest first, then one from the oldest end after every three, so the oldest stalled threads
 * drain while the user still remembers the new ones.
 */
export function interleaveBacklog<T>(newestFirst: ReadonlyArray<T>): Array<T> {
  const ordered: Array<T> = [];
  let front = 0;
  let back = newestFirst.length - 1;
  while (front <= back) {
    for (let taken = 0; taken < NEW_CARDS_PER_OLDER && front <= back; taken++) {
      ordered.push(newestFirst[front++]!);
    }
    if (front <= back) ordered.push(newestFirst[back--]!);
  }
  return ordered;
}

export interface LineInput {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly nowMs: number;
  /** Settled threads the quick check flagged. */
  readonly settledTooEarly: ReadonlySet<ThreadId>;
  /** Skipped threads, in skip order, with the brief key they were skipped at. */
  readonly skipped: ReadonlyMap<ThreadId, string>;
  /** Threads with an action in its undo window stay off the line. */
  readonly held: ReadonlySet<ThreadId>;
  /** Threads whose ready brief says to leave them settled, with the brief key it was written for. */
  readonly leaveSettled: ReadonlyMap<ThreadId, string>;
}

export interface LineCard extends StalledThread {
  readonly skipped: boolean;
}

const byThreadId = (left: StalledThread, right: StalledThread) =>
  left.shell.id.localeCompare(right.shell.id);

/**
 * The line: threads waiting on the user first, oldest question first; then the rest newest first
 * with the backlog interleaved; then settled-too-early threads whose brief says to leave them
 * settled; then skipped threads, in skip order, until the thread changes.
 */
export function buildLine(input: LineInput): ReadonlyArray<LineCard> {
  const stalled = input.threads.flatMap((shell) => {
    if (input.held.has(shell.id)) return [];
    const entry = stalledThread(shell, input.nowMs, input.settledTooEarly.has(shell.id));
    return entry === null ? [] : [entry];
  });
  const skippedAt = new Map([...input.skipped.keys()].map((threadId, index) => [threadId, index]));
  const isSkipped = (entry: StalledThread) => input.skipped.get(entry.shell.id) === entry.briefKey;
  const leftSettled = (entry: StalledThread) =>
    entry.reason === "settled_too_early" &&
    input.leaveSettled.get(entry.shell.id) === entry.briefKey;
  const waiting = stalled
    .filter((entry) => !isSkipped(entry) && entry.reason === "waiting")
    .sort((left, right) => left.sinceMs - right.sinceMs || byThreadId(left, right));
  const rest = stalled
    .filter((entry) => !isSkipped(entry) && entry.reason !== "waiting")
    .sort((left, right) => right.sinceMs - left.sinceMs || byThreadId(left, right));
  const skipped = stalled
    .filter(isSkipped)
    .sort(
      (left, right) =>
        (skippedAt.get(left.shell.id) ?? 0) - (skippedAt.get(right.shell.id) ?? 0) ||
        byThreadId(left, right),
    );
  return [
    ...waiting.map((entry) => ({ ...entry, skipped: false })),
    ...interleaveBacklog(rest.filter((entry) => !leftSettled(entry))).map((entry) => ({
      ...entry,
      skipped: false,
    })),
    ...rest.filter(leftSettled).map((entry) => ({ ...entry, skipped: false })),
    ...skipped.map((entry) => ({ ...entry, skipped: true })),
  ];
}

/**
 * A cancelled turn can leave a request open even after the same decision was made elsewhere.
 * Require the writer's checked fact and its source. Never infer consent from prose, or suppress
 * a live form or approval. "yes-stale" is the spelling in older stored briefs.
 */
export function resolvedDecision(
  question: CeoPendingQuestion | null,
  brief: CeoBriefContent,
): "complete" | "followup" | null {
  if (
    question?.kind !== "question" ||
    question.answeredBy !== "message" ||
    question.multipleQuestions ||
    brief.confidence !== "high"
  )
    return null;
  const facts = brief.factsDigest.split(";").map((fact) => fact.trim());
  if (!facts.includes("pending-question=resolved") && !facts.includes("pending-question=yes-stale"))
    return null;
  const evidence = brief.looseEnds.filter((end) => end.kind === "question");
  if (evidence.length !== 1 || !evidence[0]?.coveredBy?.trim() || !evidence[0].evidence.trim())
    return null;
  return brief.verdict === "settle" &&
    brief.needs.trim().toLowerCase() === "nothing" &&
    brief.options.length === 0 &&
    brief.unverified.length === 0 &&
    brief.looseEnds.every((end) => end.kind !== "resource" && end.coveredBy?.trim())
    ? "complete"
    : "followup";
}

/** Whether a brief's pick settles and sends nothing, or, with no pick, its verdict is to settle. */
export function recommendsLeavingSettled(brief: CeoBriefContent): boolean {
  if (brief.recommended === null) return brief.verdict === "settle";
  const pick = brief.options[brief.recommended];
  return (
    pick !== undefined && pick.after === "settle" && (pick.messageToThread?.trim() ?? "") === ""
  );
}

/** The agent promising more work of its own, such as "I'll check CI" or "Next, I will rerun it". */
const PROMISE = /\bI(?:['’]ll| will| am going to|['’]m going to)\b(?! not\b)/i;

const CODE_OR_LINK = /```[\s\S]*?```|`[^`\n]*`|https?:\/\/\S+/g;

/** Why the quick check thinks a thread was settled too early. */
export type SettledTooEarlySignal = "open_pull_request" | "asks" | "promises";

/** What a thread's last reply says to the quick check: it asks something, or promises more. */
export type ReplySignal = "asks" | "promises" | null;

/** Why the quick check thinks the thread was settled too early, from its last reply alone. */
export function replySignal(reply: string | undefined): ReplySignal {
  if (reply === undefined) return null;
  const prose = reply.replace(CODE_OR_LINK, " ");
  // A question to the user is near the end of the reply.
  if (prose.slice(-600).includes("?")) return "asks";
  return PROMISE.test(prose) ? "promises" : null;
}

/**
 * Whether a settled thread is one the quick check looks at: an agent or an auto-settle rule settled
 * it in the last week. The user's own settles, and ones with no recorded source, never count.
 */
export function isRecentSettleNotByUser(shell: OrchestrationV2ThreadShell, nowMs: number): boolean {
  const settledAt = millis(shell.settledAt);
  return (
    isUserThread(shell) &&
    shell.latestRunId !== null &&
    shell.settledOverride === "settled" &&
    shell.settlementSource != null &&
    NOT_THE_USERS_SETTLE.has(shell.settlementSource) &&
    settledAt !== null &&
    nowMs - settledAt <= SETTLED_TOO_EARLY_DAYS * DAY_MS
  );
}

/**
 * The quick check for a settled thread: an agent or an auto-settle rule settled it in the last
 * week, and it still has an open pull request, or its last reply asks something or promises a
 * follow-up. It reads the thread as it is, so a pull request that merges changes the answer.
 */
export function settledTooEarlySignal(input: {
  readonly shell: OrchestrationV2ThreadShell;
  readonly nowMs: number;
  /** `replySignal` of the latest run's last reply. */
  readonly reply: ReplySignal;
}): SettledTooEarlySignal | null {
  if (!isRecentSettleNotByUser(input.shell, input.nowMs)) return null;
  const openPullRequest = (input.shell.pullRequests ?? []).some(
    (link) => link.source !== "stack-dismissed" && link.snapshot?.state === "open",
  );
  return openPullRequest ? "open_pull_request" : input.reply;
}
