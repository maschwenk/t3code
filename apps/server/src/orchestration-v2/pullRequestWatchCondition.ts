import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type {
  PullRequestWatchOutcome,
  ThreadPullRequestConditionMet,
  ThreadPullRequestLink,
  ThreadPullRequestUntold,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

import {
  type PullRequestReviewers,
  type PullRequestStanding,
  type PullRequestWatchChange,
  type PullRequestWatchReport,
  PULL_REQUEST_WATCH_VERDICT_LOOKBACK_MS,
  failedCheckLine,
  isFailedCheck,
  joinUntold,
  listed,
  monitorPullRequestStamps,
  newsLines,
  oneLine,
  standingLines,
  untoldLines,
  withUntold,
} from "./pullRequestWatch.ts";

type Condition = NonNullable<ThreadPullRequestWatch["condition"]>;
type MetOutcome = ThreadPullRequestConditionMet["outcome"];

const WAITED_FOR: Record<PullRequestWatchOutcome, string> = {
  "checks-passed": "required checks passed",
  "checks-passed-and-approved": "required checks passed and approved",
  "check-failed": "a required check failed",
  "changes-requested": "changes requested",
  "left-merge-queue": "removed from the merge queue",
  "merged-or-closed": "merged or closed",
};

/** News the outcome's own evidence already tells. */
const TOLD_BY: Partial<Record<MetOutcome, ReadonlyArray<PullRequestWatchChange["kind"]>>> = {
  "checks-passed": ["checks-passed"],
  "checks-passed-and-approved": ["checks-passed"],
  "check-failed": ["checks-failed", "checks-finished"],
  "left-merge-queue": ["merge-queue-removed"],
};

export type ConditionDetail = Pick<
  PullRequestDetail,
  "reviewDecision" | "autoMergeEnabled" | "mergeQueueRemoval"
>;

const isApproved = (detail: ConditionDetail, reviewers: PullRequestReviewers | null) =>
  detail.reviewDecision === "approved" ||
  // Without a review rule the host decides nothing, so the reviews themselves must say it.
  (detail.reviewDecision == null &&
    reviewers !== null &&
    reviewers.approved.length > 0 &&
    reviewers.changesRequested.length === 0);

/** A change request the agent was told of before it set the condition is not what it waits for. */
function changesRequested(
  { known, changeRequest }: ThreadPullRequestWatch,
  detail: ConditionDetail,
  reviewers: PullRequestReviewers | null,
): boolean {
  const isNew = ({ id, at }: { readonly id: string; readonly at: string }) => {
    if (known === undefined) return true;
    const after = Date.parse(at) - Date.parse(known.through);
    return after > 0 || (after === 0 && !known.remarkIds.includes(id));
  };
  if (reviewers?.changeRequests !== undefined) return reviewers.changeRequests.some(isNew);
  if (detail.reviewDecision === "changes-requested" && known === undefined) return true;
  // A host that never shows every review shows each new one on one read, which the watch keeps.
  return reviewers === null && changeRequest !== undefined && isNew(changeRequest);
}

/** What a watch has told its agent. One that ended or was replaced before its wake told nothing. */
export function toldByWatch(watch: ThreadPullRequestWatch): ThreadPullRequestWatch["known"] {
  const unread =
    watch.condition === undefined ? watch.untold?.wakes === true : watch.met?.told !== true;
  if (unread) return watch.known;
  return {
    through: watch.remarksThrough,
    remarkIds: watch.remarkIds,
    ...(watch.mergeQueueRemovalId != null && { removalId: watch.mergeQueueRemovalId }),
  };
}

/** What a watch saw and never told, for the watch that comes next: an ordinary one, or a wait. */
export function untoldByWatch(
  { met, untold }: ThreadPullRequestWatch,
  next: "ordinary" | "wait",
): Pick<ThreadPullRequestWatch, "untold" | "met"> {
  if (met === undefined) return { untold };
  if (met.told === true) return {};
  return next === "wait"
    ? { untold, met: { ...met, told: false } }
    : { untold: withNews(untold, met) };
}

const withNews = (
  untold: ThreadPullRequestUntold | undefined,
  { news }: Pick<ThreadPullRequestConditionMet, "news">,
) => joinUntold(untold, news === undefined ? undefined : { total: 1, lines: [news], wakes: true });

/** A conditional watch as its wake's turn starts, which tells the agent all it knows. */
export const conditionTold = (watch: ThreadPullRequestWatch): ThreadPullRequestWatch =>
  watch.met === undefined ? watch : { ...watch, met: { ...watch.met, told: true } };

/** The links whose conditional watch ended for a wake that never ran, each with its watch on again. */
export function linksToWatchAgain(
  thread: Parameters<typeof threadPullRequestsOf>[0],
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<ThreadPullRequestLink> {
  const stamps = monitorPullRequestStamps(source);
  return threadPullRequestsOf(thread).flatMap(({ endedWatch, ...link }) => {
    const unread =
      link.watch === undefined &&
      endedWatch?.met !== undefined &&
      stamps.some(
        (stamp) =>
          threadPullRequestKeysEqual(link, stamp) &&
          stamp.watchStartedAt === endedWatch.startedAt &&
          stamp.conditionMetAt === endedWatch.met?.at,
      );
    if (!unread) return [];
    return [{ ...link, watch: { ...endedWatch, met: { ...endedWatch.met, told: false } } }];
  });
}

/**
 * Stays true on later reads, unlike the news of it, until the pull request is queued again, which
 * a read shows as auto-merge even when someone queued it by hand.
 */
function leftMergeQueue(watch: ThreadPullRequestWatch, detail: ConditionDetail): boolean {
  const removal = detail.mergeQueueRemoval;
  return (
    removal !== undefined &&
    removal.reason !== "merged" &&
    detail.autoMergeEnabled !== true &&
    removal.id !== watch.known?.removalId &&
    Date.parse(removal.removedAt) >=
      Date.parse(watch.startedAt) - PULL_REQUEST_WATCH_VERDICT_LOOKBACK_MS
  );
}

export const deadlinePassed = (watch: ThreadPullRequestWatch, now: number): boolean =>
  watch.condition?.deadline !== undefined && Date.parse(watch.condition.deadline) <= now;

/** The outcome that holds on this read of an open pull request, bad news first. */
export function pullRequestConditionOutcome(input: {
  readonly condition: Condition;
  readonly detail: ConditionDetail;
  readonly report: Pick<PullRequestWatchReport, "next" | "gate">;
  readonly reviewers: PullRequestReviewers | null;
  readonly now: number;
}): MetOutcome | null {
  const { condition, detail, reviewers } = input;
  const { gate, next: watch } = input.report;
  const holds: Record<PullRequestWatchOutcome, () => boolean> = {
    "merged-or-closed": () => false,
    "left-merge-queue": () => leftMergeQueue(watch, detail),
    "check-failed": () => gate.checks.some(isFailedCheck),
    "changes-requested": () => changesRequested(watch, detail, reviewers),
    "checks-passed-and-approved": () => gate.passed && isApproved(detail, reviewers),
    "checks-passed": () => gate.passed,
  };
  const outcome = (Object.keys(holds) as ReadonlyArray<PullRequestWatchOutcome>).find(
    (candidate) => condition.anyOf.includes(candidate) && holds[candidate](),
  );
  return outcome ?? (deadlinePassed(watch, input.now) ? "deadline" : null);
}

/** Everything a conditional watch saw and did not wake for, kept for its one wake. */
export function conditionUntold(
  watch: ThreadPullRequestWatch,
  report: PullRequestWatchReport,
  baseBranch: string,
  outcome: MetOutcome | null = null,
): ThreadPullRequestUntold | undefined {
  const { headSha } = report.next;
  const pushed =
    watch.headSha !== null && headSha !== null && headSha !== watch.headSha
      ? [`  - New commit ${headSha.slice(0, 7)}, was ${watch.headSha.slice(0, 7)}`]
      : [];
  const context = { baseBranch, commit: headSha === null ? "" : ` on ${headSha.slice(0, 7)}` };
  const told = outcome === null ? [] : (TOLD_BY[outcome] ?? []);
  const kept = report.changes.filter((change) => !told.includes(change.kind));
  return withUntold(
    report.untold ?? report.next.untold,
    [...pushed, ...kept.flatMap((change) => newsLines(change, context))],
    kept.length > 0,
  );
}

/** Adds the outcome of a wake that never ran, once another outcome or none takes its place. */
export const withLastOutcome = (
  untold: ThreadPullRequestUntold | undefined,
  met: ThreadPullRequestWatch["met"],
  outcome: MetOutcome | null,
) => (met === undefined || met.outcome === outcome ? untold : withNews(untold, met));

const seconds = (at: string) => at.replace(/\.\d+Z$/, "Z");

export type ConditionEvidence =
  | {
      readonly kind: "read";
      readonly detail: ConditionDetail;
      readonly gate: PullRequestWatchReport["gate"];
      readonly standing: PullRequestStanding;
    }
  | {
      readonly kind: "ended";
      readonly detail: Pick<
        PullRequestDetail,
        "state" | "baseBranch" | "mergeCommitSha" | "mergedBy"
      >;
    }
  /** The deadline passed while the host could not be read. */
  | {
      readonly kind: "unread";
      /** Null when no read has worked since the server started. */
      readonly lastReadAt: string | null;
      readonly serverStartedAt: string;
    };

function missingLines(
  condition: Condition,
  { detail, gate, standing }: Extract<ConditionEvidence, { kind: "read" }>,
): ReadonlyArray<string> {
  const wantsApproval = condition.anyOf.includes("checks-passed-and-approved");
  const wantsChecks = wantsApproval || condition.anyOf.includes("checks-passed");
  const failed = gate.checks.filter(isFailedCheck);
  const running = gate.checks.filter((check) => check.status === "pending");
  const kind = gate.required ? "required checks" : "checks";
  return [
    ...(wantsChecks && !gate.passed
      ? [
          ...(gate.checks.length === 0 ? ["- No checks have reported on this commit."] : []),
          ...(running.length > 0
            ? [
                `- Still running, of ${gate.checks.length} ${kind}:`,
                ...listed(running, failedCheckLine),
              ]
            : []),
          ...(failed.length > 0 ? [`- Failed ${kind}:`, ...listed(failed, failedCheckLine)] : []),
          ...(gate.checks.length > 0 && running.length === 0 && failed.length === 0
            ? ["- Some checks are waiting for approval or could not be read."]
            : []),
        ]
      : []),
    ...(wantsApproval && !isApproved(detail, standing.reviewers) ? ["- Not approved yet."] : []),
    ...(condition.anyOf.includes("merged-or-closed") ? ["- Not merged or closed yet."] : []),
  ];
}

function evidenceLines(
  met: ThreadPullRequestConditionMet,
  condition: Condition,
  evidence: ConditionEvidence,
): ReadonlyArray<string> {
  const commit = met.headSha === null ? "" : ` on ${met.headSha.slice(0, 7)}`;
  const asOf = `, as of ${seconds(met.at)}`;
  if (evidence.kind === "ended") {
    const { detail } = evidence;
    const end =
      detail.state === "merged"
        ? `It was merged into ${detail.baseBranch}${detail.mergedBy ? ` by ${detail.mergedBy.login}` : ""}${detail.mergeCommitSha ? ` as ${detail.mergeCommitSha.slice(0, 7)}` : ""}`
        : "It was closed without merging";
    return [
      `- ${end}${asOf}.`,
      ...(condition.anyOf.includes("merged-or-closed")
        ? []
        : [
            `- So what you waited for can no longer happen: ${condition.anyOf.map((outcome) => WAITED_FOR[outcome]).join("; or ")}.`,
          ]),
    ];
  }
  if (evidence.kind === "unread" || met.outcome === "deadline") {
    const deadline = `- The deadline (${seconds(condition.deadline ?? met.at)}) passed before any of these: ${condition.anyOf.map((outcome) => WAITED_FOR[outcome]).join("; ")}.`;
    if (evidence.kind === "unread") {
      const lastRead =
        evidence.lastReadAt === null
          ? `No read for this watch has worked since T3 Code started, at ${seconds(evidence.serverStartedAt)}.${met.headSha === null ? "" : ` The last commit it saw was ${met.headSha.slice(0, 7)}.`}`
          : `Its last read was at ${seconds(evidence.lastReadAt)}${commit}.`;
      return [
        deadline,
        `- T3 Code could not read the pull request from the host at ${seconds(met.at)}, so what is still missing is not known. ${lastRead} Check it yourself.`,
      ];
    }
    return [deadline, `Still missing${commit}${asOf}:`, ...missingLines(condition, evidence)];
  }
  const { detail, gate, standing } = evidence;
  const names = listed(gate.checks, (check) => `  - ${check.name}`);
  const passed = `- The ${gate.checks.length} ${gate.required ? "required " : ""}${gate.checks.length === 1 ? "check that has" : "checks that have"} reported passed${commit}${asOf}:`;
  switch (met.outcome) {
    case "check-failed":
      return [
        `- ${gate.required ? "A required check" : "A check"} failed${commit}${asOf}:`,
        ...listed(gate.checks.filter(isFailedCheck), failedCheckLine),
      ];
    case "changes-requested": {
      const by = standing.reviewers?.changesRequested ?? [];
      return [
        `- Changes were requested${by.length > 0 ? ` by ${by.join(", ")}` : ""}${commit}${asOf}.`,
      ];
    }
    case "left-merge-queue": {
      const reason = detail.mergeQueueRemoval?.reason ?? null;
      return [
        `- It was removed from the merge queue without merging${reason === null ? "" : `: ${reason}`}${commit}${asOf}.`,
      ];
    }
    case "checks-passed-and-approved":
      return [
        passed,
        ...names,
        `- Approved${standing.reviewers?.approved.length ? ` by ${standing.reviewers.approved.join(", ")}` : ""}.`,
      ];
    default:
      return [passed, ...names];
  }
}

/** The outcome in one line, unless it is the end of the wait or of the pull request itself. */
export const conditionNews = (
  met: ThreadPullRequestConditionMet,
  condition: Condition,
  evidence: ConditionEvidence,
): string | undefined =>
  evidence.kind === "read" && met.outcome !== "deadline"
    ? oneLine(evidenceLines(met, condition, evidence))
    : undefined;

const NOT_REPORTED =
  "- The host does not list a check that has not started, so confirm that none is missing before you merge.";

const CLOSING =
  "T3 Code stopped watching this PR, and it stays linked. Act on this as your task requires. To wait for something else, call watch_pull_request with a new condition and end your turn.";

export function pullRequestConditionMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly condition: Condition;
  readonly met: ThreadPullRequestConditionMet;
  readonly evidence: ConditionEvidence;
  readonly untold: ThreadPullRequestUntold | undefined;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { condition, evidence, met } = input;
  const summary =
    met.outcome === "deadline"
      ? "deadline passed"
      : evidence.kind === "ended"
        ? evidence.detail.state
        : WAITED_FOR[met.outcome];
  const outcome =
    met.outcome === "checks-passed" ||
    met.outcome === "checks-passed-and-approved" ||
    (evidence.kind === "ended" && evidence.detail.state === "merged")
      ? "completed"
      : met.outcome === "check-failed" || met.outcome === "left-merge-queue"
        ? "failed"
        : "updated";
  return {
    text: [
      `Your wait on pull request #${input.number} (${input.url}) is over:`,
      ...evidenceLines(met, condition, evidence),
      ...(met.outcome === "checks-passed" || met.outcome === "checks-passed-and-approved"
        ? [NOT_REPORTED]
        : []),
      ...untoldLines(input.untold, "- Since you last looked:"),
      ...(evidence.kind === "read" ? standingLines(evidence.standing) : []),
      "",
      CLOSING,
    ].join("\n"),
    notification: {
      source: { kind: "monitor" },
      outcome,
      summary: `#${input.number}: ${summary}, stopped watching`,
    },
  };
}
