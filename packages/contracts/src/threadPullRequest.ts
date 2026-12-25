import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  PullRequestActor,
  PullRequestChecksState,
  PullRequestMergeability,
  PullRequestReviewDecision,
  PullRequestState,
} from "./pullRequest.ts";

export const ThreadLinkedPullRequest = Schema.Struct({
  projectId: ProjectId,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
});
export type ThreadLinkedPullRequest = typeof ThreadLinkedPullRequest.Type;

/**
 * stack-dismissed hides an unlinked pull request so neither stack sync, tracked-repository
 * discovery, nor the branch fallback brings it back.
 */
export const ThreadPullRequestLinkSource = Schema.Literals([
  "manual",
  "created",
  "agent",
  "stack",
  "stack-dismissed",
]);
export type ThreadPullRequestLinkSource = typeof ThreadPullRequestLinkSource.Type;

export const ThreadPullRequestSnapshot = Schema.Struct({
  state: PullRequestState,
  title: TrimmedNonEmptyString,
  headBranch: GitRefName,
  baseBranch: GitRefName,
  isDraft: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
  syncedAt: IsoDateTime,
  closedAt: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(PullRequestActor)),
  additions: Schema.optional(NonNegativeInt),
  deletions: Schema.optional(NonNegativeInt),
  changedFiles: Schema.optional(NonNegativeInt),
  reviewDecision: Schema.optional(Schema.NullOr(PullRequestReviewDecision)),
  checksState: Schema.optional(Schema.NullOr(PullRequestChecksState)),
  mergeability: Schema.optional(PullRequestMergeability),
  rebaseRequired: Schema.optional(Schema.Boolean),
});
export type ThreadPullRequestSnapshot = typeof ThreadPullRequestSnapshot.Type;

export const ThreadPullRequestStackLayer = Schema.Struct({
  number: PositiveInt,
  headBranch: GitRefName,
  state: PullRequestState,
});
export type ThreadPullRequestStackLayer = typeof ThreadPullRequestStackLayer.Type;

/** Layers run bottom to top. */
export const ThreadPullRequestStack = Schema.Struct({
  kind: Schema.Literal("native"),
  id: TrimmedNonEmptyString,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  base: GitRefName,
  layers: Schema.Array(ThreadPullRequestStackLayer),
});
export type ThreadPullRequestStack = typeof ThreadPullRequestStack.Type;

export const ThreadPullRequestKey = Schema.Struct({
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
});
export type ThreadPullRequestKey = typeof ThreadPullRequestKey.Type;

/**
 * What a watch can wait for on the pull request's current head. "Checks" are the required ones, or
 * every check where the host marks none as required.
 */
export const PullRequestWatchOutcome = Schema.Literals([
  "checks-passed",
  "checks-passed-and-approved",
  "check-failed",
  "changes-requested",
  "left-merge-queue",
  "merged-or-closed",
]);
export type PullRequestWatchOutcome = typeof PullRequestWatchOutcome.Type;

/** The first outcome that holds, or the deadline, wakes the agent once and ends the watch. */
export const PullRequestWatchCondition = Schema.Struct({
  anyOf: Schema.Array(PullRequestWatchOutcome).check(Schema.isMinLength(1)),
  deadline: Schema.optional(IsoDateTime),
});
export type PullRequestWatchCondition = typeof PullRequestWatchCondition.Type;

export const ThreadPullRequestConditionMet = Schema.Struct({
  outcome: Schema.Union([PullRequestWatchOutcome, Schema.Literal("deadline")]),
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  at: IsoDateTime,
  /**
   * True on the ended watch once the wake's turn starts; without it the agent was told nothing.
   * False once that wake can no longer run: a restart cut it, or another wait took over.
   */
  told: Schema.optional(Schema.Boolean),
  /** The outcome in one line, to tell another way if this wake never runs. */
  news: Schema.optional(Schema.String),
  /** The deadline passed while the host could not be read. */
  unread: Schema.optional(Schema.Boolean),
});
export type ThreadPullRequestConditionMet = typeof ThreadPullRequestConditionMet.Type;

/** Keeps only the newest lines, so the thread record stays small. */
export const ThreadPullRequestUntold = Schema.Struct({
  total: PositiveInt,
  lines: Schema.Array(Schema.String),
  /** Some of it would have woken an ordinary watch, so the next one tells it at once. */
  wakes: Schema.optional(Schema.Boolean),
});
export type ThreadPullRequestUntold = typeof ThreadPullRequestUntold.Type;

export const ThreadPullRequestWatch = Schema.Struct({
  startedAt: IsoDateTime,
  headSha: Schema.NullOr(TrimmedNonEmptyString),
  failedChecks: Schema.Array(TrimmedNonEmptyString),
  passed: Schema.Boolean,
  passedChecks: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * Marks one wake owed once every check has finished: the checks still pending when the required
   * ones passed early, or the failed ones while a failure keeps the required ones from passing.
   */
  owedChecks: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Reported approval holds keyed by workflow run URL, or check name when no run URL is known. */
  awaitingApproval: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  remarksThrough: IsoDateTime,
  /** Reported remarks at remarksThrough, so late arrivals at that timestamp still count. */
  remarkIds: Schema.Array(TrimmedNonEmptyString),
  /** Failed pre-merge checks last reported from a CodeRabbit comment, which it repeats on edits. */
  reportedPreMergeFailures: Schema.optional(
    Schema.Struct({ remarkId: TrimmedNonEmptyString, digest: TrimmedNonEmptyString }),
  ),
  /** News that did not wake the agent, newest last. The next wake tells it. */
  untold: Schema.optional(ThreadPullRequestUntold),
  conflicting: Schema.Boolean,
  rebaseRequired: Schema.optional(Schema.Boolean),
  /** Last removal seen; null after an empty read, absent before the first read. */
  mergeQueueRemovalId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Consecutive comment-only wakes; limited to prevent bot loops. */
  wakes: NonNegativeInt,
  /**
   * Record pre-existing conflicts and check results on the first reliable read.
   * Checks waiting on a maintainer still need a notification.
   */
  awaitingBaseline: Schema.optional(Schema.Literals(["all", "checks"])),
  /**
   * When the head was first read without any check, until a check shows up or the agent is told
   * none did. Null once either happened; absent on watches saved before it existed.
   */
  checksAwaitedSince: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * Whether the host was still running checks on the head at the last read. Only then does the
   * watch keep its thread waiting; absent on watches not read since it existed.
   */
  checksPending: Schema.optional(Schema.Boolean),
  /** When a push cleared the checks answer, until the host catches up. */
  pushedAt: Schema.optional(IsoDateTime),
  /** How long the watch holds its thread. Absent means until every check finished. */
  until: Schema.optional(Schema.Literal("merged")),
  /** Wake once, for this, instead of on every change. */
  condition: Schema.optional(PullRequestWatchCondition),
  /**
   * What the agent had been told when it set this watch, so a condition is not met by it. An
   * ordinary watch has it only until it tells what an earlier wait kept to itself.
   */
  known: Schema.optional(
    Schema.Struct({
      through: IsoDateTime,
      /** The remarks made at `through` it was told; hosts can stamp several to one second. */
      remarkIds: Schema.Array(TrimmedNonEmptyString),
      removalId: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  /**
   * The start of the first of the watches that this one replaced while they were on. Remarks since
   * then count, and the ordinary wakes those watches queued stay due.
   */
  onSince: Schema.optional(IsoDateTime),
  /** The newest change request read and not taken back, for hosts that cannot list every review. */
  changeRequest: Schema.optional(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      at: IsoDateTime,
      by: Schema.NullOr(TrimmedNonEmptyString),
    }),
  ),
  /**
   * The wake sent for the condition. The watch goes on until that wake's turn starts, so a wake
   * waiting behind a busy agent is dropped or replaced when a later read no longer agrees.
   */
  met: Schema.optional(ThreadPullRequestConditionMet),
  /** Set on an ended watch when Stop cleared it, so the next turn is told once. */
  stoppedAt: Schema.optional(IsoDateTime),
});
export type ThreadPullRequestWatch = typeof ThreadPullRequestWatch.Type;

/** `merged` also ends when the PR closes or the agent unwatches it. */
export const PullRequestWatchUntil = Schema.Literals(["checks", "merged"]);
export type PullRequestWatchUntil = typeof PullRequestWatchUntil.Type;

export const ThreadPullRequestLink = Schema.Struct({
  ...ThreadPullRequestKey.fields,
  url: TrimmedNonEmptyString,
  /** An actual browser or clone URL; older agent display URLs may be synthesized. */
  repositoryWebUrl: Schema.optional(TrimmedNonEmptyString),
  source: ThreadPullRequestLinkSource,
  reviewTarget: Schema.optional(Schema.Boolean),
  linkedAt: IsoDateTime,
  snapshot: Schema.NullOr(ThreadPullRequestSnapshot),
  stack: Schema.NullOr(ThreadPullRequestStack),
  watch: Schema.optional(ThreadPullRequestWatch),
  /** Resume from the ended watch to avoid duplicate notifications. */
  endedWatch: Schema.optional(ThreadPullRequestWatch),
});
export type ThreadPullRequestLink = typeof ThreadPullRequestLink.Type;
