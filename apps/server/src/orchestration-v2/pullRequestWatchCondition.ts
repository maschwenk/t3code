import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import type {
  PullRequestWatchOutcome,
  ThreadPullRequestConditionMet,
  ThreadPullRequestUntold,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";

import {
  type PullRequestReviewers,
  type PullRequestStanding,
  type PullRequestWatchChange,
  type PullRequestWatchReport,
  PULL_REQUEST_WATCH_VERDICT_LOOKBACK_MS,
  failedCheckLine,
  isFailedCheck,
  listed,
  newsLines,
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
  condition: Condition,
  detail: ConditionDetail,
  reviewers: PullRequestReviewers | null,
): boolean {
  const at = reviewers?.changesRequestedAt;
  if (at !== undefined) {
    return (
      condition.knownThrough === undefined || Date.parse(at) > Date.parse(condition.knownThrough)
    );
  }
  return detail.reviewDecision === "changes-requested" && condition.knownThrough === undefined;
}

/** Stays true on later reads, unlike the news of it, until the pull request is queued again. */
function leftMergeQueue(watch: ThreadPullRequestWatch, detail: ConditionDetail): boolean {
  const removal = detail.mergeQueueRemoval;
  return (
    removal !== undefined &&
    removal.reason !== "merged" &&
    detail.autoMergeEnabled !== true &&
    removal.id !== watch.condition?.knownRemovalId &&
    Date.parse(removal.removedAt) >=
      Date.parse(watch.startedAt) - PULL_REQUEST_WATCH_VERDICT_LOOKBACK_MS
  );
}

export const deadlinePassed = (watch: ThreadPullRequestWatch, now: number): boolean =>
  watch.condition?.deadline !== undefined && Date.parse(watch.condition.deadline) <= now;

/** The outcome that holds on this read of an open pull request, bad news first. */
export function pullRequestConditionOutcome(input: {
  readonly watch: ThreadPullRequestWatch;
  readonly condition: Condition;
  readonly detail: ConditionDetail;
  readonly gate: PullRequestWatchReport["gate"];
  readonly reviewers: PullRequestReviewers | null;
  readonly now: number;
}): MetOutcome | null {
  const { condition, detail, gate, reviewers, watch } = input;
  const holds: Record<PullRequestWatchOutcome, () => boolean> = {
    "merged-or-closed": () => false,
    "left-merge-queue": () => leftMergeQueue(watch, detail),
    "check-failed": () => gate.checks.some(isFailedCheck),
    "changes-requested": () => changesRequested(condition, detail, reviewers),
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
  return withUntold(report.untold ?? report.next.untold, [
    ...pushed,
    ...report.changes
      .filter((change) => !told.includes(change.kind))
      .flatMap((change) => newsLines(change, context)),
  ]);
}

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
  | { readonly kind: "unread"; readonly lastReadAt: string | null };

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
      return [
        deadline,
        `- T3 Code could not read the pull request from the host at ${seconds(met.at)}, so what is still missing is not known. ${evidence.lastReadAt === null ? "It has not read it since it started." : `Its last read was at ${seconds(evidence.lastReadAt)}${commit}.`} Check it yourself.`,
      ];
    }
    return [deadline, `Still missing${commit}${asOf}:`, ...missingLines(condition, evidence)];
  }
  const { detail, gate, standing } = evidence;
  const names = listed(gate.checks, (check) => `  - ${check.name}`);
  const passed = `- All ${gate.checks.length} ${gate.required ? "required " : ""}${gate.checks.length === 1 ? "check" : "checks"} passed${commit}${asOf}:`;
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
