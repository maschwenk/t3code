import { graphemePrefix } from "@t3tools/shared/graphemes";
import type {
  OrchestrationV2Notification,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestUntold,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps evaluatePullRequestWatch pure.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Bounds consecutive comment-only wakes to stop bot reply loops; check, conflict, or push news resets it. */
export const PULL_REQUEST_WATCH_WAKE_LIMIT = 10;
/** How long a head may go without any check before the agent is told none reported. */
export const PULL_REQUEST_WATCH_NO_CHECKS_MS = 15 * 60_000;
/**
 * A new watch starts its remark cursor this far back, for approvals and change requests only.
 * An agent usually reads the PR a minute or two before it watches, and a verdict landing in
 * that gap would otherwise count as old and never wake it.
 */
export const PULL_REQUEST_WATCH_VERDICT_LOOKBACK_MS = 10 * 60_000;
const LISTED_ITEMS = 10;
const SNIPPET_LENGTH = 200;

type Verdict = "approved" | "changes-requested" | "dismissed";

/** Hosts spell review states differently: GitHub `CHANGES_REQUESTED`, Gitea `changes_requested`. */
export function verdictOf(
  remark: Pick<PullRequestComment, "kind" | "reviewState">,
): Verdict | null {
  if (remark.kind !== "review") return null;
  switch (remark.reviewState?.toLowerCase().replaceAll("_", "-")) {
    case "approved":
      return "approved";
    case "changes-requested":
      return "changes-requested";
    case "dismissed":
      return "dismissed";
    default:
      return null;
  }
}

export interface PullRequestReviewers {
  readonly approved: ReadonlyArray<string>;
  readonly changesRequested: ReadonlyArray<string>;
  /** The reviews behind `changesRequested`. */
  readonly changeRequests?: ReadonlyArray<{ readonly id: string; readonly at: string }>;
}

/** The parts of a review that say who approved or asked for changes. */
export type PullRequestVerdictRemark = Pick<
  PullRequestComment,
  "id" | "kind" | "author" | "reviewState" | "createdAt"
>;

/** Each reviewer's latest approval or change request; a dismissal clears it. */
export function pullRequestReviewers(
  remarks: ReadonlyArray<PullRequestVerdictRemark>,
): PullRequestReviewers {
  const latest = new Map<string, { verdict: Verdict; id: string; at: string }>();
  for (const remark of remarks.toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  )) {
    const verdict = verdictOf(remark);
    if (verdict !== null && remark.author !== null) {
      latest.set(remark.author.login, { verdict, id: remark.id, at: remark.createdAt });
    }
  }
  const by = (verdict: Verdict) => [...latest].filter(([, review]) => review.verdict === verdict);
  const changesRequested = by("changes-requested");
  return {
    approved: by("approved").map(([login]) => login),
    changesRequested: changesRequested.map(([login]) => login),
    ...(changesRequested.length > 0 && {
      changeRequests: changesRequested.map(([, { id, at }]) => ({ id, at })),
    }),
  };
}

export type PullRequestWatchChange =
  | { readonly kind: "checks-failed"; readonly failed: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "checks-passed"; readonly count: number; readonly required: boolean }
  | {
      readonly kind: "checks-finished";
      readonly passed: number;
      readonly failing: ReadonlyArray<PullRequestCheck>;
    }
  | { readonly kind: "checks-awaiting-approval"; readonly checks: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "remarks"; readonly remarks: ReadonlyArray<PullRequestComment> }
  | { readonly kind: "no-checks"; readonly minutes: number }
  | { readonly kind: "conflicting" }
  | { readonly kind: "needs-rebase" }
  | { readonly kind: "merge-queue-removed"; readonly reason: string | null }
  /** An earlier wait saw news it did not tell, which `untold` lists. */
  | { readonly kind: "held-back" };

export interface PullRequestWatchReport {
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  /** What earlier reads and this one kept quiet. A wake tells it, so `next` then drops it. */
  readonly untold?: ThreadPullRequestUntold | undefined;
  /** The checks that decide "passed" on this read, whether or not that is news. */
  readonly gate: {
    readonly checks: ReadonlyArray<PullRequestCheck>;
    readonly required: boolean;
    readonly passed: boolean;
  };
  readonly next: ThreadPullRequestWatch;
  readonly exhausted: boolean;
}

export const isFailedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

// A GitHub Actions job's URL extends its workflow run's URL; their names need not match.
const workflowRunOf = (url: string | null) => url?.match(/^.*\/actions\/runs\/\d+/)?.[0] ?? null;
const isRunJob = (check: PullRequestCheck) => /\/actions\/runs\/\d+\/job/.test(check.url ?? "");
// A fork approval holds a whole run. An environment holds one job, and a run can have several.
// Older versions saved the bare run URL for both.
const approvalKey = (check: PullRequestCheck) => {
  const run = workflowRunOf(check.url);
  if (run === null) return check.name;
  return isRunJob(check) ? `${run} ${check.name}` : `${run}/`;
};

const runningReview = Schema.Struct({
  status: Schema.Literal("running"),
  has_any_findings: Schema.NullOr(Schema.Literal(false)),
  has_unresolved_findings: Schema.NullOr(Schema.Literal(false)),
});
// The connector can send an all-null security review when only code review runs.
const inactiveReview = Schema.Struct({
  commit_sha: Schema.Null,
  status: Schema.Null,
  has_any_findings: Schema.Null,
  has_unresolved_findings: Schema.Null,
});
const decodeCodexProgress = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code_review: runningReview,
      security_review: Schema.optional(Schema.Union([Schema.Null, inactiveReview, runningReview])),
    }),
  ),
);

const botLogin = (remark: PullRequestComment) =>
  remark.author?.login.toLowerCase().replace(/\[bot\]$/, "");

/** Identifies the failed pre-merge checks in a CodeRabbit summary; null when it lists none. */
function preMergeFailuresDigest(body: string): string | null {
  const start = body.indexOf("Failed checks");
  if (start === -1) return null;
  const end = body.indexOf("<!-- pre_merge_checks_walkthrough_end -->", start);
  return NodeCrypto.createHash("sha256")
    .update(body.slice(start, end === -1 ? undefined : end))
    .digest("base64url");
}

function isReviewAcknowledgement(
  remark: PullRequestComment,
  reported: ThreadPullRequestWatch["reportedPreMergeFailures"],
): boolean {
  const login = botLogin(remark);
  if (login === "chatgpt-codex-connector" && remark.kind === "issue-comment") {
    const header = remark.body.slice(0, 2_000);
    const state =
      /^<!-- codex-pull-request-review-summary -->\s*<!-- codex-review-state:v1 ([^\r\n]+) -->/.exec(
        header,
      )?.[1];
    return (
      state !== undefined &&
      header.includes("<summary><strong>Codex Review Summary</strong>: 🔄 Running</summary>") &&
      Option.isSome(decodeCodexProgress(state))
    );
  }
  if (login !== "coderabbitai") return false;
  if (
    /<!-- This is an auto-generated reply by CodeRabbit -->[\s\S]*?<summary>[^\p{L}<]*Actions? performed<\/summary>\s*(?:<dl>\s*<dd>\s*<br>\s*)?(?:Full review|Review) triggered\./u.test(
      remark.body.slice(0, 1_000),
    )
  ) {
    return true;
  }
  // Other notices share this marker, such as "Too many files!", which the agent can act on.
  if (
    !/<!-- This is an auto-generated comment: rate limited by coderabbit\.ai -->\s*> \[!WARNING\]\s*> ## Review limit reached\s/.test(
      remark.body.slice(0, 2_000),
    )
  ) {
    return false;
  }
  // The notice sits above the last walkthrough, whose failed checks may not have been reported.
  const failures = preMergeFailuresDigest(remark.body);
  return failures === null || (reported?.remarkId === remark.id && reported.digest === failures);
}

const QUALIFIERS =
  "(?:(?:new|major|minor|critical|blocking|actionable|significant|security|high|medium|low|open|unresolved|or|and),? ){0,5}";
const PROBLEMS =
  "(?:findings?|issues?|problems?|concerns?|bugs?|comments?|errors?|failures?|warnings?|regressions?)";
/** A verdict in a headline. */
const CLEAN_RESULT = new RegExp(
  `\\b(?:no|zero|0) ${QUALIFIERS}${PROBLEMS}(?:(?:, |,? (?:or|and) )${PROBLEMS})*\\b` +
    `|\\b(?:didn['’]t|did not) find any ${QUALIFIERS}(?:issues|problems|bugs)\\b`,
  "gi",
);

const FAULT_NOUN = "(?:finding|issue|problem|concern|bug|error|failure|warning|regression)";
const FAULT = `(?:${FAULT_NOUN}s?|failed|failing|regressed)`;
/** What a count above one is of, so "the 404 failure" is not 404 failures. */
const FAULTS = `(?:${FAULT_NOUN}(?:s\\b|\\(s\\))|(?:failed|failing|regressed)\\b)`;
// What can stand between a count and what it counts. A preposition or a verb starts another
// statement, as in "no tests for errors".
const BETWEEN =
  "(?:(?!(?:for|of|on|in|to|with|when|if|and|but|that|is|are|was|were|has|have)\\b)[\\w/-]+,? ){0,4}?";
/** What a comment says is not wrong: a count of zero, or a problem it calls fixed. */
const NOT_A_FAULT = new RegExp(
  `(?<![\\w.,/-])(?:no|zero|0) ${BETWEEN}${FAULT}(?:(?:, |,? (?:or|and) )${BETWEEN}${FAULT})*\\b` +
    `|\\b${FAULT}(?:[:*]+(?: +\\**)?| *\\()(?:0|none)\\b` +
    `|\\b${FAULT}(?: (?:is|are|was|were|has|have|been|now|already))* (?:fixed|resolved)\\b`,
  "gi",
);
/** Trouble wherever it stands in a comment. A number after `#` or `-` names an issue. */
const FLAGGED = new RegExp(
  `(?<![#\\w.,-])(?:1 ${BETWEEN}${FAULT}\\b|[1-9]\\d{0,3} ${BETWEEN}${FAULTS})` +
    `|\\b${FAULT}(?:[:*]+(?: +\\**)?| *\\()[1-9]|:x:|:warning:|❌|🔴|⚠|🚨`,
  "i",
);
// In both, a word inside a path such as `src/errors.ts` names a file.
const TROUBLE =
  /(?<![\w./-])(?:fail(?:s|ed|ing|ures?)?|errors?|blocked|unresolved|timed out|did not complete|incomplete|partial(?:ly)?|cancell?ed|action (?:needed|required)|changes requested|warnings?|regress(?:ions?|ed)|exceed(?:s|ed)?)\b(?!\.\w)/i;
/** Says that something went wrong: "tests failed on Linux", not "failed uploads retry". */
const WENT_WRONG =
  /(?<![\w./-])(?:(?:failed|cancell?ed|blocked|regressed|unresolved|incomplete)(?!\.\w)(?=\W*$|[^\w\s-]| (?:for|on|in|to|with|at|by|because|due|after|during|and|but|while|when)\b)|(?:is|are|still) failing|timed out|did not complete|exceeds|action (?:needed|required)|changes requested)/i;
/** A title about a fault: "Failed tests", "Backend test failures", not "Regression check". */
const FAULT_TITLE =
  /^\W*(?:(?:failed|failing)\b|(?:\w+ ){0,3}(?:failures?|errors?|regressions?|conflicts?)(?: (?:detected|found))?\W*$)/i;
const CHANGE =
  "(?:add|fix|remov|delet|renam|updat|chang|replac|mov|handl|guard|cover|document|avoid|resolv|revert|rebas|split|address|correct)(?:e|e?s|e?d|ing)?\\b";
/** A clause that asks for a change to the code. "Please" alone can ask for a reaction or a reply. */
const REQUEST = new RegExp(
  `\\b(?:please|consider|recommend|suggest|you (?:\\w+ )?(?:should|must|need to)|(?:should|must|needs? to) be)\\b.{0,200}?\\b${CHANGE}` +
    `|\\b${CHANGE}.{0,200}\\bbefore merging\\b|^\\W*nits?:`,
  "i",
);
const NOTHING_ASKED = /\b(?:no|none|nothing)\b/i;
const HEADING = /^[\s>]*(?:#{1,6} .*|(\*\*|__)[^*]+\1:?\s*)$/;
const SUMMARY_TAG = /<summary\b[^<>]*>((?:(?!<\/?summary\b)[\s\S])*)<\/summary>/gi;
const TABLE_RULE = /^\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?)?$/;
const IS_FAULT = new RegExp(`\\b${FAULT}\\b`, "i");
/** A key to the marks a report uses, such as "⚠️: size increased". */
const LEGEND = /^\s*(?:❌|🔴|⚠\uFE0F?|🚨)\s*:/;
/** A longer line or table cell is prose, where "error" can be about the change. */
const STATUS_WORDS = 8;
/** Coverage reports on GitHub pass 220,000 characters. A comment longer than this stays news unread. */
const SCANNED_LENGTH = 262_144;

const tableCells = (row: string) =>
  row
    .trim()
    .replaceAll(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
/** The count a cell starts with, past any marks: 2 for "+2" and "**2** (3%)", 0 for a decrease. */
const countOf = (cell: string | undefined) => {
  const [, sign, count] = /^[^\w+−-]*([+−-]?)(\d[\d,]*)/.exec(cell ?? "") ?? [];
  return count === undefined ? undefined : /[−-]/.test(sign ?? "") ? "0" : count;
};

/**
 * A comment as statements to search, without code, whose names and logs quote words like "error".
 * A table says each count beside what it counts ("3 Failed"), so a column's title alone says
 * nothing. A row about a fault counts its last number, which is the total or the difference.
 */
function statementsOf(body: string): ReadonlyArray<string> {
  const titled = body.replaceAll(SUMMARY_TAG, (_, title: string) => `\n\n# ${title.trim()}\n\n`);
  const lines = visibleText(titled, false).split("\n");
  const statements: Array<string> = [];
  let titles: ReadonlyArray<string> | undefined;
  lines.forEach((line, index) => {
    if (!line.includes("|")) {
      titles = undefined;
      statements.push(line);
    } else if (TABLE_RULE.test((lines[index + 1] ?? "").trim())) {
      titles = tableCells(line);
    } else if (titles === undefined) {
      statements.push(line);
    } else if (!TABLE_RULE.test(line.trim())) {
      const columns = titles;
      const cells = tableCells(line);
      const [label = "", ...rest] = cells;
      const total = IS_FAULT.test(label) ? rest.map(countOf).findLast(Boolean) : undefined;
      if (total !== undefined) statements.push(`${total} ${label}`);
      cells.slice(total === undefined ? 0 : 1).forEach((cell, at) => {
        const title = columns[total === undefined ? at : at + 1] ?? "";
        const count = IS_FAULT.test(title) ? countOf(cell) : undefined;
        statements.push(count === undefined ? cell : `${count} ${title} ${cell}`);
      });
    }
  });
  return statements
    .map((statement) => statement.replace(LEGEND, " ").replaceAll(NOT_A_FAULT, " ").trim())
    .filter((statement) => statement !== "");
}

/**
 * News from a bot that leaves the agent nothing to do: an approval that asks for nothing, a review
 * that found nothing, or a comment a CI workflow posted. Anything not plainly clean stays news.
 */
function isRoutineBotRemark(remark: PullRequestComment): boolean {
  if (remark.author === null || remark.kind === "review-comment") return false;
  if (remark.author.isBot !== true && !remark.author.login.endsWith("[bot]")) return false;
  const verdict = verdictOf(remark);
  if (verdict !== null && (verdict !== "approved" || remark.approvalConfirmed === false)) {
    return false;
  }
  if (remark.body.length > SCANNED_LENGTH) return false;
  const statements = statementsOf(remark.body);
  if (statements.some((statement) => FLAGGED.test(statement))) return false;
  if (
    statements
      .flatMap((statement) => statement.split(/[.!?;,]/))
      .some((clause) => REQUEST.test(clause) && !NOTHING_ASKED.test(clause))
  ) {
    return false;
  }
  const byWorkflow = verdict === null && botLogin(remark) === "github-actions";
  // A clean review goes on to describe the change, where "error" and "failed" are ordinary words,
  // so past its first line only its headings are read for them. A workflow's comment is a report.
  const reported = (statement: string, index: number) =>
    HEADING.test(statement)
      ? WENT_WRONG.test(statement) || FAULT_TITLE.test(statement)
      : (byWorkflow || index === 0) && WENT_WRONG.test(statement);
  if (statements.some(reported)) return false;
  if (
    byWorkflow &&
    statements.some(
      (statement) =>
        !HEADING.test(statement) &&
        statement.split(/\s+/, STATUS_WORDS + 1).length <= STATUS_WORDS &&
        TROUBLE.test(statement),
    )
  ) {
    return false;
  }
  if (verdict === "approved") return true;
  // Only the headline is a verdict. Further down, "no errors" can be part of a request.
  const [headline = ""] = visibleText(remark.body).trim().split("\n");
  return headline.replaceAll(CLEAN_RESULT, "") !== headline || (byWorkflow && headline !== "");
}

const commentUrl = (line: string) => / (https?:\/\/\S+#\S+)$/.exec(line)?.[1];

export function withUntold(
  untold: ThreadPullRequestUntold | undefined,
  lines: ReadonlyArray<string>,
  wakes = false,
): ThreadPullRequestUntold | undefined {
  if (lines.length === 0) return untold;
  // A comment edited in place has said one thing, so its new line replaces the old.
  const said = new Set(lines.map(commentUrl));
  const kept = (untold?.lines ?? []).filter((line) => {
    const url = commentUrl(line);
    return url === undefined || !said.has(url);
  });
  const dropped = (untold?.lines.length ?? 0) - kept.length;
  return {
    total: (untold?.total ?? 0) - dropped + lines.length,
    lines: [...kept, ...lines].slice(-LISTED_ITEMS),
    ...((wakes || untold?.wakes === true) && { wakes: true }),
  };
}

/** Quiet news kept in two places, oldest first. */
export function joinUntold(
  older: ThreadPullRequestUntold | undefined,
  newer: ThreadPullRequestUntold | undefined,
): ThreadPullRequestUntold | undefined {
  const joined = withUntold(older, newer?.lines ?? [], newer?.wakes);
  return joined && newer
    ? { ...joined, total: joined.total + newer.total - newer.lines.length }
    : joined;
}

/** The watch once a message has told its quiet news. */
export const withoutUntold = ({
  untold: _,
  ...watch
}: ThreadPullRequestWatch): ThreadPullRequestWatch => watch;

export function evaluatePullRequestWatch(
  watch: ThreadPullRequestWatch,
  detail: Pick<
    PullRequestDetail,
    | "capabilities"
    | "headSha"
    | "checks"
    | "mergeability"
    | "viewer"
    | "author"
    | "rebaseRequired"
    | "mergeQueueRemoval"
    | "reviewDecision"
  > & {
    /** From every page of the conversation, which `remarks` need not hold. */
    readonly reviewers?: PullRequestReviewers | null;
  },
  remarks: ReadonlyArray<PullRequestComment> | null,
  now: number,
): PullRequestWatchReport {
  const changes: Array<PullRequestWatchChange> =
    watch.condition === undefined && watch.untold?.wakes === true ? [{ kind: "held-back" }] : [];
  // A read without a head says nothing about pushes, so it keeps the last known one.
  const headSha = detail.headSha ?? watch.headSha;
  const headMoved = watch.headSha !== null && headSha !== watch.headSha;
  const checksBaseline = watch.awaitingBaseline !== undefined && !headMoved;

  // Hosts can return no checks on read failure; preserve prior state.
  let failedChecks = headMoved ? [] : watch.failedChecks;
  let passed = headMoved ? false : watch.passed;
  let passedChecks = headMoved ? [] : watch.passedChecks;
  let owedChecks = headMoved ? [] : (watch.owedChecks ?? []);
  const owedBefore = owedChecks;
  let awaitingApproval = headMoved ? [] : (watch.awaitingApproval ?? []);
  // A watch with no answer (saved before the field, or since a push) waits only while the clock
  // below runs.
  let checksPending = headMoved ? false : (watch.checksPending ?? watch.checksAwaitedSince != null);
  // An unavailable approval read cannot establish success or that no checks exist.
  const unread = detail.checks.some((check) => check.placeholder === true);
  const checks = detail.checks.filter((check) => check.placeholder !== true);
  const failed = checks.filter(isFailedCheck);
  const held = checks.filter((check) => check.status === "action-required");
  const unfinished = checks.filter((check) => check.status === "pending" || held.includes(check));
  const newlyAwaiting: PullRequestCheck[] = [];
  // What passed before a hold is not news on the first read, or when an older version told of it.
  let passedEarlier = watch.headSha === null && held.length > 0;
  const failedBefore = failedChecks;
  const newlyFailed = failed.filter((check) => !failedBefore.includes(check.name));
  let toldFailed = false;
  if (checks.length > 0) {
    // A run awaiting approval waits on a person, like a review, so only running checks count.
    // An unfinished baseline read keeps the seed below for the next one.
    checksPending =
      checks.some((check) => check.status === "pending") ||
      (checksBaseline && unread && watch.checksPending === true);
    // The baseline hides failures from before the watch, but CI running at the start can fail
    // before the first read.
    toldFailed = newlyFailed.length > 0 && (!checksBaseline || watch.checksPending === true);
    if (toldFailed) {
      changes.push({ kind: "checks-failed", failed: newlyFailed });
    }
    failedChecks = failed.map((check) => check.name);

    // Even the first read can find blocked CI. Runs on one head can appear in separate reads.
    const awaitingNow = new Set<string>();
    for (const check of held) {
      const key = approvalKey(check);
      if (awaitingNow.has(key)) continue;
      awaitingNow.add(key);
      if (awaitingApproval.includes(workflowRunOf(key) ?? "")) passedEarlier = true;
      else if (!awaitingApproval.includes(key)) newlyAwaiting.push(check);
    }

    // Reads can omit a hold. Keep a run's until its jobs show up, and a check's until it has a
    // result. GitHub shows one of several same-named checks, so any result under the name counts.
    const nameUnfinished = (name: string) => {
      const matching = checks.filter((check) => check.name === name);
      return (
        matching.length === 0 ||
        matching.some((check) => check.status === "pending" || check.status === "action-required")
      );
    };
    // GitHub deduplicates jobs across runs, so a visible pending job may hide one in an awaited run.
    // A pending check without a URL could be such a job; one with another host's URL cannot.
    const jobsPending = checks.some(
      (check) =>
        check.status === "pending" && (check.url === null || workflowRunOf(check.url) !== null),
    );
    const finished = new Set(
      jobsPending
        ? []
        : checks
            .filter((check) => check.status !== "action-required" && check.status !== "pending")
            .map((check) => workflowRunOf(check.url)),
    );
    awaitingApproval = [
      ...awaitingNow,
      ...awaitingApproval.filter((key) => {
        const run = workflowRunOf(key);
        if (awaitingNow.has(key)) return false;
        if (run === null) return nameUnfinished(key);
        if (key.startsWith(`${run} `)) return nameUnfinished(key.slice(run.length + 1));
        return !finished.has(run) && !held.some((check) => workflowRunOf(check.url) === run);
      }),
    ];
  }
  const required = checks.filter((check) => check.required === true);
  // Holds this read shows leave the other checks to pass alone. Required ones wait for a held
  // workflow run, whose jobs may be required, but not for an optional job.
  const gate = required.length > 0 ? required : checks.filter((check) => !held.includes(check));
  const apart = checks
    .filter((check) => required.length === 0 || (check.required !== true && isRunJob(check)))
    .map(approvalKey);
  const passedNow =
    gate.length > 0 &&
    awaitingApproval.every((key) => apart.includes(key)) &&
    gate.every((check) => check.status !== "pending" && !isFailedCheck(check));
  if (checks.length > 0 && !(unread && passedNow)) {
    const gateNames = gate.map((check) => check.name);
    // A pass told on this head stays told through reruns until a gate check fails.
    const told = passed && passedChecks.length === 0 ? gateNames : passedChecks;
    const gateFailed = gate.some(isFailedCheck);
    // Checks can start and finish between sweeps; a new name in the gate is news.
    const gateGrew = gateNames.some((name) => !told.includes(name));
    // Other checks still pending when required ones passed are owed one wake when all settle.
    // Only those are owed, so later advisory churn never wakes. One turned required is gate news.
    const owed =
      !gateFailed && told.length > 0
        ? checks
            .filter((check) => check.required !== true && owedChecks.includes(check.name))
            .map((check) => check.name)
        : [];
    const settled =
      failed.length === 0 &&
      awaitingApproval.length === 0 &&
      checks.every((check) => check.status !== "pending");
    // A read can miss a hold, so nothing owed is dropped while one is known.
    owedChecks = !gateFailed && told.length > 0 && awaitingApproval.length > 0 ? owedChecks : owed;
    if (passedNow && (told.length === 0 || gateGrew)) {
      // CI running at the start that has since settled green is news. The start rollup can be
      // pending only on optional checks, so a passed gate alone is not.
      const ranBefore = watch.checksPending === true || failedBefore.length > 0;
      const news = checksBaseline
        ? watch.checksPending === true && (required.length === 0 || settled)
        : required.length > 0 || ranBefore || !passedEarlier;
      if (news) {
        changes.push({ kind: "checks-passed", count: gate.length, required: required.length > 0 });
      }
      owedChecks =
        required.length > 0
          ? unfinished.filter((check) => check.required !== true).map((check) => check.name)
          : [];
    } else if (settled && owed.length > 0) {
      changes.push({ kind: "checks-passed", count: checks.length, required: false });
      owedChecks = [];
    } else if (gateFailed) {
      // A failed gate never sends the passed wake. A failure seen while other checks run, or a
      // rerun, owes one wake once all have finished; one first told after the others finished gets
      // it now. When every check failed, the failed wake lists all of CI. Only emptiness of the
      // owed list matters, and the failed checks are never empty.
      const rerun = failedBefore.some((name) => !failedChecks.includes(name));
      const running =
        unread ||
        awaitingApproval.length > 0 ||
        checks.some((check) => check.status === "pending" || check.status === "action-required");
      if (running) {
        if (owedBefore.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
      } else if (owedBefore.length > 0 || rerun || (toldFailed && failed.length < checks.length)) {
        changes.push({
          kind: "checks-finished",
          passed: checks.filter((check) => check.status === "success").length,
          failing: failed,
        });
      }
    }
    passed = passedNow;
    // Without required checks, told names add up, so a varying check list cannot wake twice.
    passedChecks = gateFailed
      ? []
      : !passedNow
        ? told
        : required.length > 0
          ? gateNames
          : [...new Set([...told, ...gateNames])];
  }
  const awaiting = changes.some((change) => change.kind === "checks-passed") ? held : newlyAwaiting;
  if (awaiting.length > 0) changes.push({ kind: "checks-awaiting-approval", checks: awaiting });

  // Only a head never read with checks waits for them; a legacy watch's clock starts at its next
  // push. CI can register late on any host, so every host waits, but running out of time is news
  // only where a host always reports checks: elsewhere an empty list can mean there are none.
  const awaitedBefore =
    headMoved || watch.awaitingBaseline === "all"
      ? DateTime.formatIso(DateTime.makeUnsafe(now))
      : (watch.checksAwaitedSince ?? null);
  let checksAwaitedSince = checks.length > 0 ? null : awaitedBefore;
  const awaitedMs = checksAwaitedSince === null ? 0 : now - Date.parse(checksAwaitedSince);
  if (!unread && awaitedMs >= PULL_REQUEST_WATCH_NO_CHECKS_MS) {
    if (detail.capabilities.checksAlwaysReport === true) {
      changes.push({ kind: "no-checks", minutes: Math.round(awaitedMs / 60_000) });
    }
    checksAwaitedSince = null;
    checksPending = false;
  } else if (checksAwaitedSince !== null) {
    checksPending = true;
  }

  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  const startedAt = Date.parse(watch.onSince ?? watch.startedAt);
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  // Hosts can stamp remarks to the second, so remarks at the boundary time are told apart by ID.
  // Before the watch began only approvals and change requests count; the agent handles older
  // comments itself before it watches.
  const fresh = (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    const verdict = verdictOf(remark);
    return (
      (at > through || (at === through && !watch.remarkIds.includes(remark.id))) &&
      (at > startedAt || verdict === "approved" || verdict === "changes-requested") &&
      remark.author?.login.toLowerCase() !== own
    );
  });
  let reportedPreMergeFailures = watch.reportedPreMergeFailures;
  const actionable = fresh.filter(
    (remark) => !isReviewAcknowledgement(remark, watch.reportedPreMergeFailures),
  );
  for (const remark of actionable) {
    if (remark.kind !== "issue-comment" || botLogin(remark) !== "coderabbitai") continue;
    const digest = preMergeFailuresDigest(remark.body);
    if (digest !== null) reportedPreMergeFailures = { remarkId: remark.id, digest };
    else if (reportedPreMergeFailures?.remarkId === remark.id) reportedPreMergeFailures = undefined;
  }
  // An agent that stays to merge after approval waits for exactly this verdict, bot or not. Without
  // a review rule the host decides nothing, so the approval counts unless a reviewer wants changes.
  const awaitedApproval =
    watch.until === "merged" &&
    (detail.reviewDecision === "approved" ||
      (detail.reviewDecision == null &&
        (detail.reviewers ?? pullRequestReviewers(remarks ?? [])).changesRequested.length === 0));
  const isQuiet = (remark: PullRequestComment) =>
    isRoutineBotRemark(remark) && !(awaitedApproval && verdictOf(remark) === "approved");
  const news = actionable.filter((remark) => !isQuiet(remark));
  if (news.length > 0) changes.push({ kind: "remarks", remarks: news });
  const untold = withUntold(watch.untold, actionable.filter(isQuiet).map(remarkLine));
  const latest = Math.max(through, ...fresh.map((remark) => Date.parse(activeAt(remark))));
  const atLatest = fresh.filter((remark) => Date.parse(activeAt(remark)) === latest);
  const remarksThrough = latest === through ? watch.remarksThrough : activeAt(atLatest[0]!);
  const remarkIds = [
    ...(latest === through ? watch.remarkIds : []),
    ...atLatest.map((remark) => remark.id),
  ];

  let changeRequest = watch.changeRequest;
  for (const remark of fresh.toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  )) {
    const verdict = verdictOf(remark);
    const by = remark.author?.login ?? null;
    if (verdict === "changes-requested") {
      changeRequest = { id: remark.id, at: remark.createdAt, by };
    } else if (verdict !== null && by === changeRequest?.by) changeRequest = undefined;
  }

  // Like a failed check, a conflict or rebase a push did not resolve is news for the new head.
  const toldConflict = !headMoved && watch.conflicting;
  if (watch.awaitingBaseline !== "all" && detail.mergeability === "conflicting" && !toldConflict) {
    changes.push({ kind: "conflicting" });
  }
  const toldRebase = !headMoved && watch.rebaseRequired === true;
  if (watch.awaitingBaseline !== "all" && detail.rebaseRequired === true && !toldRebase) {
    changes.push({ kind: "needs-rebase" });
  }
  const rebaseRequired = detail.rebaseRequired ?? (headMoved ? undefined : watch.rebaseRequired);
  // "unknown" is a host still computing after a push; only a clean answer clears a conflict.
  const conflicting =
    detail.mergeability === "unknown" ? toldConflict : detail.mergeability === "conflicting";

  // The queue's checks run on a commit of its own, so its head can stay green after the queue
  // drops it. After the first read, IDs avoid comparing the server clock with the host clock.
  // The initial read uses whole seconds to exclude historical removals.
  const removal = detail.mergeQueueRemoval;
  if (
    removal !== undefined &&
    // Merging also records a removal, up to a second before the pull request reads as merged.
    removal.reason !== "merged" &&
    removal.id !== watch.mergeQueueRemovalId &&
    (watch.mergeQueueRemovalId !== undefined ||
      Date.parse(removal.removedAt) >= Math.floor(Date.parse(watch.startedAt) / 1000) * 1000)
  ) {
    changes.push({ kind: "merge-queue-removed", reason: removal.reason });
  }
  // Null records an empty baseline; historical IDs are saved without waking the watch.
  const mergeQueueRemovalId = removal?.id ?? watch.mergeQueueRemovalId ?? null;

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const wakes = (progress ? 0 : watch.wakes) + (commentsOnly ? 1 : 0);
  return {
    changes,
    ...(changes.length > 0 && untold !== undefined && { untold }),
    gate: { checks: gate, required: required.length > 0, passed: passedNow && !unread },
    next: {
      startedAt: watch.startedAt,
      headSha,
      failedChecks,
      passed,
      passedChecks,
      owedChecks,
      awaitingApproval,
      remarksThrough,
      remarkIds,
      ...(reportedPreMergeFailures !== undefined && { reportedPreMergeFailures }),
      ...(changes.length === 0 && untold !== undefined && { untold }),
      conflicting,
      rebaseRequired,
      mergeQueueRemovalId,
      wakes,
      // Only a read that cannot be trusted to show the checks leaves the baseline to the next one.
      ...(checksBaseline &&
        (unread || (detail.headSha === undefined && checks.length === 0)) && {
          awaitingBaseline: "checks" as const,
        }),
      checksAwaitedSince,
      checksPending,
      ...(watch.until !== undefined && { until: watch.until }),
      ...(watch.condition !== undefined && { condition: watch.condition }),
      ...(watch.known !== undefined &&
        (watch.condition !== undefined || changes.length === 0) && { known: watch.known }),
      ...(watch.onSince !== undefined && { onSince: watch.onSince }),
      ...(changeRequest !== undefined && { changeRequest }),
    },
    exhausted: commentsOnly && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT,
  };
}

// GitHub renders these, so in a remark's prose they are presentation, not what the reviewer said.
// Lowercase only: `Promise<T>` is a type argument.
const TAG_NAMES =
  "a|abbr|b|blockquote|br|caption|cite|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|tt|ul|var";
// A code span comes first so its tags stay literal; it cannot cross a blank line. A tag stops at
// the next `<`, which keeps unclosed openers from rescanning the rest of the body.
const PROSE_MARKUP = new RegExp(
  "(?<!`)(?<ticks>`+)(?!`)(?:(?!\\n[ \\t\\r]*\\n)[\\s\\S])*?(?<!`)\\k<ticks>(?!`)" +
    `|<(?<closing>/?)(?<name>${TAG_NAMES})(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`,
  "g",
);

function withoutTags(prose: string, keepCode: boolean): string {
  // An opener glued to an identifier is a type argument (`Vec<code>`); it and its closer stay.
  const kept = new Map<string, number>();
  let text = "";
  let from = 0;
  for (const match of prose.matchAll(PROSE_MARKUP)) {
    const name = match.groups?.name;
    if (name === undefined) {
      if (keepCode) continue;
      text += `${prose.slice(from, match.index)} `;
      from = match.index + match[0].length;
      continue;
    }
    const held = kept.get(name) ?? 0;
    if (match.groups?.closing === "/") {
      if (held > 0) {
        kept.set(name, held - 1);
        continue;
      }
    } else if (/\w/.test(prose.charAt(match.index - 1))) {
      kept.set(name, held + 1);
      continue;
    }
    text += `${prose.slice(from, match.index)} `;
    from = match.index + match[0].length;
  }
  return text + prose.slice(from);
}

// Drops HTML tags from Markdown prose. Fenced and indented code blocks pass through untouched, or
// are dropped along with code spans.
function withoutMarkup(body: string, keepCode: boolean): string {
  const parts: Array<string> = [];
  let prose: Array<string> = [];
  let fence: string | undefined;
  let afterText = false;
  const code = (line: string) => {
    if (prose.length > 0) parts.push(withoutTags(prose.join("\n"), keepCode));
    prose = [];
    if (keepCode) parts.push(line);
    afterText = false;
  };
  for (const line of body.split("\n")) {
    if (fence !== undefined) {
      const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
      if (
        closer !== undefined &&
        closer.charAt(0) === fence.charAt(0) &&
        closer.length >= fence.length
      ) {
        fence = undefined;
      }
      code(line);
      continue;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
    if (opener?.[1] !== undefined && !(opener[1].startsWith("`") && opener[2]?.includes("`"))) {
      fence = opener[1];
      code(line);
    } else if (!afterText && /^(?: {4}| {0,3}\t)\s*\S/.test(line)) {
      // Indented code needs a blank line before it; after text the indent is a continuation.
      code(line);
    } else {
      prose.push(line);
      afterText = line.trim() !== "";
    }
  }
  if (prose.length > 0) parts.push(withoutTags(prose.join("\n"), keepCode));
  return parts.join("\n");
}

const visibleText = (body: string, keepCode = true) =>
  withoutMarkup(body.replaceAll(/<!--[\s\S]*?-->/g, " "), keepCode);

function snippet(body: string): string {
  const text = visibleText(body).replaceAll(/\s+/g, " ").trim();
  if (text.length <= SNIPPET_LENGTH) return text;
  return `${graphemePrefix(text, SNIPPET_LENGTH - 3)}...`;
}

export function listed<T>(items: ReadonlyArray<T>, line: (item: T) => string): Array<string> {
  const lines = items.slice(0, LISTED_ITEMS).map(line);
  if (items.length > LISTED_ITEMS) lines.push(`  - and ${items.length - LISTED_ITEMS} more`);
  return lines;
}

const approvalBatch = (checks: ReadonlyArray<PullRequestCheck>) => ({
  total: checks.length,
  lines: checks
    .slice(0, LISTED_ITEMS)
    .map((check) => `  - ${check.name}${check.url ? ` ${check.url}` : ""}`),
});

const approvalLines = (
  batch: { readonly total: number; readonly lines: readonly string[] },
  commit: string,
) => [
  `- Checks are waiting for approval or action from a maintainer${commit}:`,
  ...batch.lines,
  ...(batch.total > batch.lines.length ? [`  - and ${batch.total - batch.lines.length} more`] : []),
];

export const failedCheckLine = (check: PullRequestCheck) =>
  `  - ${check.name}${check.status === "failure" ? "" : ` (${check.status})`}${check.url ? ` ${check.url}` : ""}`;

function remarkLine(remark: PullRequestComment): string {
  const where = remark.path === null ? "" : ` on ${remark.path}`;
  const body = snippet(remark.body);
  const verdict = remark.reviewState ?? "reviewed";
  const said =
    body.length > 0
      ? `"${body}"`
      : remark.approvalConfirmed === false
        ? `${verdict} (not confirmed as current)`
        : verdict;
  return `  - ${remark.author?.login ?? "someone"}${where}: ${said}${remark.url ? ` ${remark.url}` : ""}`;
}

const UNTOLD_HEADING = "- Since the last update, without waking you:";

export function untoldLines(
  untold: ThreadPullRequestUntold | undefined,
  heading = UNTOLD_HEADING,
): ReadonlyArray<string> {
  if (untold === undefined) return [];
  const earlier = untold.total - untold.lines.length;
  return [heading, ...(earlier > 0 ? [`  - ${earlier} earlier`] : []), ...untold.lines];
}

/** The quiet news a watch message tells, so replacing or dropping it unread loses none. */
export function untoldIn(text: string): ThreadPullRequestUntold | undefined {
  const lines = text.split("\n");
  const heading = lines.indexOf(UNTOLD_HEADING);
  if (heading === -1) return undefined;
  const after = lines.slice(heading + 1);
  const end = after.findIndex((line) => !line.startsWith("  - "));
  const items = end === -1 ? after : after.slice(0, end);
  const earlier = /^ {2}- (\d+) earlier$/.exec(items[0] ?? "")?.[1];
  const kept = earlier === undefined ? items : items.slice(1);
  return { total: Number(earlier ?? 0) + kept.length, lines: kept };
}

function changeLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): Array<string> {
  switch (change.kind) {
    case "checks-failed":
      return [`- Checks failed${context.commit}:`, ...listed(change.failed, failedCheckLine)];
    case "checks-finished":
      return [
        `- Every check has finished${context.commit}: ${change.passed} passed, ${change.failing.length} still failing:`,
        ...listed(change.failing, failedCheckLine),
      ];
    case "checks-awaiting-approval":
      return approvalLines(approvalBatch(change.checks), context.commit);
    case "checks-passed":
      return [
        `- All ${change.count} ${change.required ? "required " : ""}${change.count === 1 ? "check" : "checks"} passed${context.commit}.`,
      ];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, remarkLine),
      ];
    case "no-checks":
      return [
        `- No checks have reported${context.commit} after ${change.minutes} minutes. None may be configured to run on this change.`,
      ];
    case "needs-rebase":
      return [`- The branch requires a rebase onto ${context.baseBranch}.`];
    case "conflicting":
      return [`- The branch now conflicts with ${context.baseBranch}.`];
    case "held-back":
      return [];
    case "merge-queue-removed":
      return [
        `- It was removed from the merge queue without merging${change.reason === null ? "" : `: ${change.reason}`}.`,
      ];
  }
}

/** One line per item, for news kept until a later wake. */
export function newsLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): ReadonlyArray<string> {
  if (change.kind === "remarks") return change.remarks.map(remarkLine);
  return [oneLine(changeLines(change, context))];
}

/** A headline and the items under it, as one item of a list. */
export function oneLine([headline = "", ...items]: ReadonlyArray<string>): string {
  const names = items.map((item) => item.replace(/^ *- /, "").replace(/ https?:\/\/\S+$/, ""));
  return `  ${headline}${names.length > 0 ? ` ${names.join(", ")}` : ""}`;
}

const SUMMARY: Record<PullRequestWatchChange["kind"], string> = {
  "checks-failed": "checks failed",
  "checks-passed": "checks passed",
  "checks-finished": "checks finished",
  "checks-awaiting-approval": "checks await approval",
  remarks: "new comments",
  "no-checks": "no checks reported",
  conflicting: "merge conflict",
  "needs-rebase": "rebase required",
  "merge-queue-removed": "removed from merge queue",
  "held-back": "news from your last wait",
};

const WATCHING_CLOSING =
  "Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.";
const WATCHING_CLOSING_PLURAL =
  "Look into each item and act on it as your task requires. Each PR T3 Code still watches stays linked and watched, so do not link, watch, or list them again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request for each first so the thread returns to their inbox.";

export interface PullRequestWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

export type MonitorPullRequestStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["pullRequest"]
>;

/** The pull requests a wake tells of. */
export function monitorPullRequestStamps(
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<MonitorPullRequestStamp> {
  if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
  return [source.pullRequest, ...(source.otherPullRequests ?? [])];
}

/** One wake for news on several pull requests, with the closing instructions said once. */
export function combinePullRequestWatchWakes(
  wakes: readonly [PullRequestWatchWake, ...ReadonlyArray<PullRequestWatchWake>],
): PullRequestWatchWake {
  if (wakes.length === 1) return wakes[0];
  const closing = `\n\n${WATCHING_CLOSING}`;
  const watching = wakes.some((wake) => wake.text.endsWith(closing));
  const outcomes = wakes.map((wake) => wake.notification.outcome);
  return {
    text: [
      ...wakes.map((wake) =>
        wake.text.endsWith(closing) ? wake.text.slice(0, -closing.length) : wake.text,
      ),
      ...(watching ? [WATCHING_CLOSING_PLURAL] : []),
    ].join("\n\n"),
    notification: {
      source: { kind: "monitor" },
      outcome: outcomes.includes("failed")
        ? "failed"
        : outcomes.every((outcome) => outcome === "completed")
          ? "completed"
          : "updated",
      summary: wakes.map((wake) => wake.notification.summary).join("; "),
    },
  };
}

export interface PullRequestStanding extends Pick<
  PullRequestDetail,
  "baseBranch" | "isDraft" | "mergeability" | "reviewDecision" | "autoMergeEnabled"
> {
  /** Null when no read of the conversation has been complete yet. */
  readonly reviewers: PullRequestReviewers | null;
}

function reviewStanding({ reviewDecision, reviewers }: PullRequestStanding): string {
  const by = (logins: ReadonlyArray<string> | undefined) =>
    logins === undefined || logins.length === 0 ? "" : ` by ${logins.join(", ")}`;
  const approved = by(reviewers?.approved);
  const changes = by(reviewers?.changesRequested);
  switch (reviewDecision) {
    case "approved":
      return `approved${approved}`;
    case "changes-requested":
      return `changes requested${changes}`;
    case "review-required":
      return approved === ""
        ? "review required, not approved yet"
        : `review required, approved so far${approved}`;
  }
  // Without a review rule the host decides nothing, so the reviews themselves are the state.
  if (changes !== "") return `changes requested${changes}`;
  if (approved !== "") return `approved${approved}`;
  return reviewers === null ? "not known yet" : "no approvals or change requests";
}

function mergeStanding(standing: PullRequestStanding): string {
  const conflicts =
    standing.mergeability === "conflicting"
      ? `conflicts with ${standing.baseBranch}`
      : standing.mergeability === "mergeable"
        ? `no conflicts with ${standing.baseBranch}`
        : `conflict check against ${standing.baseBranch} still running`;
  return [
    ...(standing.isDraft ? ["draft"] : []),
    conflicts,
    ...(standing.autoMergeEnabled === true ? ["auto-merge on"] : []),
  ].join(", ");
}

const STANDING_HEADING = "Where it stands now:";

export function standingLines(standing: PullRequestStanding): ReadonlyArray<string> {
  return [
    "",
    STANDING_HEADING,
    `- Review: ${reviewStanding(standing)}.`,
    `- Merge: ${mergeStanding(standing)}.`,
  ];
}

/** The standing section of a watch message's text, so rebuilding a queued message keeps it. */
function standingLinesOf(text: string): ReadonlyArray<string> {
  const lines = text.split("\n");
  const heading = lines.lastIndexOf(STANDING_HEADING);
  return heading === -1 ? [] : ["", ...lines.slice(heading, heading + 3)];
}

export function pullRequestWatchEndMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly untold?: ThreadPullRequestUntold | undefined;
  readonly detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { detail } = input;
  const merged = detail.state === "merged";
  const how = merged
    ? [
        `was merged into ${detail.baseBranch}`,
        detail.mergedBy ? ` by ${detail.mergedBy.login}` : "",
        detail.mergeCommitSha ? ` as ${detail.mergeCommitSha.slice(0, 7)}` : "",
      ].join("")
    : "was closed without merging";
  return {
    text: [
      `Pull request #${input.number} (${input.url}) ${how}, so T3 Code stopped watching it.`,
      merged
        ? "Do anything you planned for after the merge, such as checking the deploy, then end your turn."
        : "If it is reopened, call watch_pull_request to watch it again.",
    ]
      .join(" ")
      .concat(...untoldLines(input.untold).map((line) => `\n${line}`)),
    notification: {
      source: { kind: "monitor" },
      outcome: merged ? "completed" : "updated",
      summary: `#${input.number}: ${merged ? "merged" : "closed"}, stopped watching`,
    },
  };
}

function watchText(number: number, url: string, lines: readonly string[], exhausted = false) {
  return [
    `Update on pull request #${number} (${url}), which T3 Code is watching for you:`,
    ...lines,
    "",
    exhausted
      ? `T3 Code stopped watching after ${PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again.`
      : WATCHING_CLOSING,
  ].join("\n");
}

export function extendQueuedApproval(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  source: Extract<OrchestrationV2Notification["source"], { kind: "monitor" }>,
  incomingText: string,
) {
  const { pullRequest: stamp, approvalBatch: incoming } = source;
  if (!incoming || !stamp?.headSha || source.otherPullRequests) return;
  const link = threadPullRequestsOf(projection.thread).find((candidate) =>
    threadPullRequestKeysEqual(candidate, stamp),
  );
  if (!link) return;
  const queued = new Set(
    projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  for (const message of projection.messages) {
    if (!queued.has(message.id) || !message.notification) continue;
    const previous = message.notification.source;
    if (
      previous.kind !== "monitor" ||
      previous.otherPullRequests ||
      !previous.approvalBatch ||
      !previous.pullRequest ||
      previous.pullRequest.watchStartedAt !== stamp.watchStartedAt ||
      previous.pullRequest.headSha !== stamp.headSha ||
      !threadPullRequestKeysEqual(previous.pullRequest, stamp)
    ) {
      continue;
    }

    const batch = {
      total: previous.approvalBatch.total + incoming.total,
      lines: [...previous.approvalBatch.lines, ...incoming.lines].slice(0, LISTED_ITEMS),
    };
    return {
      ...message,
      text: watchText(stamp.number, link.url, [
        ...approvalLines(batch, ` on ${stamp.headSha.slice(0, 7)}`),
        ...untoldLines(joinUntold(untoldIn(message.text), untoldIn(incomingText))),
        ...standingLinesOf(incomingText),
      ]),
      notification: { ...message.notification, source: { ...previous, approvalBatch: batch } },
    };
  }
}

/**
 * The waiting wake that newer news for the same wait replaces, with that news in it. Updated in
 * place, it keeps its turn in the queue.
 */
export function replaceQueuedConditionWake(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  text: string,
  notification: OrchestrationV2Notification,
) {
  const [stamp, ...others] = monitorPullRequestStamps(notification.source);
  if (stamp?.conditionMetAt === undefined || others.length > 0) return;
  const queued = new Set(
    projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  const message = projection.messages.find((candidate) => {
    const [previous, ...rest] = monitorPullRequestStamps(candidate.notification?.source);
    return (
      queued.has(candidate.id) &&
      previous?.conditionMetAt !== undefined &&
      rest.length === 0 &&
      previous.watchStartedAt === stamp.watchStartedAt &&
      threadPullRequestKeysEqual(previous, stamp)
    );
  });
  return message && { ...message, text, notification };
}

export function pullRequestWatchMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly headSha: string | null;
  readonly report: PullRequestWatchReport;
  readonly standing: PullRequestStanding;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { changes, exhausted } = input.report;
  const context = {
    baseBranch: input.standing.baseBranch,
    commit: input.headSha === null ? "" : ` on ${input.headSha.slice(0, 7)}`,
  };
  const only = changes.length === 1 ? changes[0] : undefined;
  const approvals =
    only?.kind === "checks-awaiting-approval" ? approvalBatch(only.checks) : undefined;
  const lines = approvals
    ? approvalLines(approvals, context.commit)
    : changes.flatMap((change) => changeLines(change, context));
  const failed = changes.some(
    (change) =>
      change.kind === "checks-failed" ||
      change.kind === "checks-finished" ||
      change.kind === "conflicting" ||
      change.kind === "needs-rebase" ||
      change.kind === "merge-queue-removed",
  );
  const summary = changes.map((change) => SUMMARY[change.kind]);
  if (exhausted) summary.push("stopped watching");
  return {
    text: watchText(
      input.number,
      input.url,
      [...lines, ...untoldLines(input.report.untold), ...standingLines(input.standing)],
      exhausted,
    ),
    notification: {
      source: { kind: "monitor", ...(approvals && { approvalBatch: approvals }) },
      outcome: failed
        ? "failed"
        : changes.every((change) => change.kind === "checks-passed")
          ? "completed"
          : "updated",
      summary: `#${input.number}: ${summary.join(", ")}`,
    },
  };
}

/**
 * A cheap superset of active threads whose payload may hold a pull request `watch` key: in
 * canonical JSON the key is the token `"watch"` or escapes one of its ASCII letters as `\u00XX`.
 * Partial indexes reject json_each, so readers recheck links exactly and must spell this the same.
 */
export const PULL_REQUEST_WATCH_CANDIDATE_CONDITION = `deleted_at IS NULL AND archived_at IS NULL
  AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0)`;
