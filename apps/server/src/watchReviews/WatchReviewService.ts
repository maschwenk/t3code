import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestSnapshot,
} from "@t3tools/contracts/threadPullRequest";
import type {
  WatchReviewResult,
  WatchReviewSubject,
} from "@t3tools/provider-core/server/textGeneration";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandWatchService from "../commandWatches/CommandWatchService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

const WATCH_REVIEW_EVERY_MS = 30 * 60_000;
// Each pass reads every thread with a linked pull request; reviews only need 30-minute accuracy.
const LOOP_INTERVAL = "5 minutes";
const REVIEW_CONCURRENCY = 2;
const WATCH_REVIEW_TIMEOUT_MS = 60_000;
// Wakes are user-role messages too, so the user's own latest message can sit behind many of them.
const USER_MESSAGES_READ = 50;
const REASON_CHARS = 600;

export class WatchReviewService extends Context.Service<
  WatchReviewService,
  {
    /** Reviews every armed watch that is due. The server loop calls it; tests call it directly. */
    readonly reviewDue: Effect.Effect<void>;
  }
>()("t3/watchReviews/WatchReviewService") {}

type Candidate = {
  /** Stable for one arming of a watch; a new watch gets a new key. */
  readonly key: string;
  readonly threadId: ThreadId;
  readonly armedAtMs: number;
} & (
  | { readonly kind: "command"; readonly watch: CommandWatchService.ArmedCommandWatch }
  | { readonly kind: "pullRequest"; readonly link: ThreadPullRequestLink }
);

interface ReviewRow {
  readonly watch_key: string;
  readonly last_reviewed_at_ms: number;
  readonly last_verdict: string | null;
  readonly last_reason: string | null;
}

const pullRequestState = (snapshot: ThreadPullRequestSnapshot | null) =>
  snapshot === null
    ? null
    : [
        snapshot.state,
        snapshot.isDraft ? "draft" : null,
        snapshot.checksState == null ? null : `checks ${snapshot.checksState}`,
        snapshot.reviewDecision == null ? null : `review ${snapshot.reviewDecision}`,
      ]
        .filter((part) => part !== null)
        .join(", ");

const subjectOf = (candidate: Candidate, now: number, cwd: string): WatchReviewSubject =>
  candidate.kind === "command"
    ? {
        kind: "command",
        label: candidate.watch.label,
        command: candidate.watch.command,
        directory: cwd,
        everyMs: candidate.watch.everyMs,
        armedForMs: now - candidate.armedAtMs,
        lastCheckAgoMs:
          candidate.watch.lastCheckAtMs === null ? null : now - candidate.watch.lastCheckAtMs,
        consecutiveFailures: candidate.watch.consecutiveFailures,
        lastError: candidate.watch.lastError,
        lastOutput: candidate.watch.lastOutput,
      }
    : {
        kind: "pullRequest",
        repository: candidate.link.repository,
        number: candidate.link.number,
        url: candidate.link.url,
        title: candidate.link.snapshot?.title ?? null,
        state: pullRequestState(candidate.link.snapshot),
        watchedForMs: now - candidate.armedAtMs,
      };

const asSentence = (reason: string) => {
  const flat = reason.replace(/\s+/g, " ").trim();
  if (flat === "") return "it gave no reason.";
  const cut = flat.length <= REASON_CHARS ? flat : `${flat.slice(0, REASON_CHARS).trimEnd()}…`;
  return /[.!?…]$/u.test(cut) ? cut : `${cut}.`;
};

const watchReviewWakeMessage = (
  candidate: Candidate,
  reason: string,
): { readonly text: string; readonly summary: string } =>
  candidate.kind === "command"
    ? {
        summary: `Watch "${candidate.watch.label}" may be watching the wrong thing`,
        text: `T3 Code's 30-minute watch check thinks your watch "${candidate.watch.label}" may not be watching the right thing: ${asSentence(reason)} If so, replace it with watch_command (the same label replaces it) or stop it with unwatch_command.`,
      }
    : {
        summary: `#${candidate.link.number}: the watch may be watching the wrong thing`,
        text: `T3 Code's 30-minute watch check thinks your watch on pull request #${candidate.link.number} (${candidate.link.url}) may not be watching the right thing: ${asSentence(reason)} If so, stop it with unwatch_pull_request.`,
      };

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Created here rather than in a migration: fork migration ids collide with upstream's
  // (see reconcileForkMigration.ts), and only this service reads the table.
  // One row per armed command or pull request watch the review has looked at, so a restart does
  // not review every watch at once. A failed review keeps the last verdict.
  yield* sql`
    CREATE TABLE IF NOT EXISTS watch_reviews (
      watch_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      last_reviewed_at_ms INTEGER NOT NULL,
      last_verdict TEXT,
      last_reason TEXT
    )
  `.pipe(Effect.orDie);
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const commandWatches = yield* CommandWatchService.CommandWatchService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const random = yield* SecureRandom.SecureRandom;

  const armedWatches = Effect.gen(function* () {
    const commands = (yield* commandWatches.armed).map((watch): Candidate => ({
      kind: "command",
      key: `command ${watch.id}`,
      threadId: watch.threadId,
      armedAtMs: watch.armedAtMs,
      watch,
    }));
    const threads = yield* projections.getThreadsWithPullRequests();
    const pullRequests = threads.flatMap((thread) =>
      visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link): Array<Candidate> =>
        // The watch reactor ends a merged or closed pull request's watch on its next read.
        link.watch === undefined ||
        // A condition promises the agent one wake, and says itself what it waits for.
        link.watch.condition !== undefined ||
        link.snapshot?.state === "merged" ||
        link.snapshot?.state === "closed"
          ? []
          : [
              {
                kind: "pullRequest",
                key: `pull-request ${thread.id} ${threadPullRequestKeyOf(link)} ${link.watch.startedAt}`,
                threadId: thread.id,
                armedAtMs: Date.parse(link.watch.startedAt),
                link,
              },
            ],
      ),
    );
    return [...commands, ...pullRequests];
  });

  const latestMessages = (threadId: ThreadId) =>
    Effect.all([
      projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user"],
        recentMessageLimit: USER_MESSAGES_READ,
      }),
      projections.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["assistant"],
        recentMessageLimit: 5,
      }),
    ]).pipe(
      Effect.map(([users, replies]) => ({
        latestUserMessage:
          users.messages.findLast((message) => message.createdBy === "user")?.text ?? null,
        latestReply:
          replies.messages.findLast((message) => !message.streaming && message.text.trim() !== "")
            ?.text ?? null,
      })),
    );

  // A failed review (verdict null) keeps the last verdict and waits for the next slot.
  const record = (candidate: Candidate, now: number, result: WatchReviewResult | null) =>
    sql`
      INSERT INTO watch_reviews (watch_key, kind, last_reviewed_at_ms, last_verdict, last_reason)
      VALUES (
        ${candidate.key}, ${candidate.kind}, ${now},
        ${result?.verdict ?? null}, ${result === null ? null : result.reason.trim()}
      )
      ON CONFLICT (watch_key) DO UPDATE SET
        last_reviewed_at_ms = excluded.last_reviewed_at_ms,
        last_verdict = COALESCE(excluded.last_verdict, watch_reviews.last_verdict),
        last_reason = COALESCE(excluded.last_reason, watch_reviews.last_reason)
    `;

  const review = Effect.fn("WatchReviewService.review")(
    function* (candidate: Candidate, previous: ReviewRow | undefined) {
      const thread = yield* engine.getThreadShell(candidate.threadId);
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
      // A command watch outside full access is skipped, not run, so there is nothing to review.
      if (candidate.kind === "command" && thread.runtimeMode !== "full-access") return;
      const project = yield* projects
        .getShell(thread.projectId)
        .pipe(Effect.map(Option.getOrUndefined));
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      if (cwd === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      const settings = yield* serverSettings.getSettings;
      const messages = yield* latestMessages(thread.id);
      const result = yield* textGeneration
        .reviewWatch({
          cwd,
          watch: subjectOf(candidate, now, cwd),
          threadTitle: thread.title,
          ...messages,
          // Only a warning about this arming: a changed command or a new pull request watch
          // starts over.
          previousWarning:
            previous?.last_verdict === "wrong" &&
            previous.last_reviewed_at_ms >= candidate.armedAtMs
              ? previous.last_reason
              : null,
          modelSelection:
            settings.watchReviewModelSelection ??
            resolveProjectSettings(settings, thread.projectId).settings
              .textGenerationModelSelection,
        })
        .pipe(Effect.timeout(WATCH_REVIEW_TIMEOUT_MS));
      if (result.verdict === "wrong") {
        const message = watchReviewWakeMessage(candidate, result.reason);
        const id = yield* random.uuidV4();
        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:watch-review:${candidate.threadId}:${id}`),
          threadId: candidate.threadId,
          messageId: MessageId.make(`message:watch-review:${id}`),
          text: message.text,
          notification: {
            source: { kind: "monitor" },
            outcome: "failed",
            summary: message.summary,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      }
      yield* record(candidate, now, result);
      yield* Effect.logInfo("watch reviewed", {
        threadId: candidate.threadId,
        kind: candidate.kind,
        verdict: result.verdict,
      });
    },
    (effect, candidate) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Watch review failed; trying again at its next review", {
                threadId: candidate.threadId,
                watchKey: candidate.key,
                cause,
              }).pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.flatMap((now) => record(candidate, now, null)),
              ),
        ),
      ),
  );

  const reviewDue: WatchReviewService["Service"]["reviewDue"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const armed = yield* armedWatches;
    const rows = yield* sql<ReviewRow>`
      SELECT watch_key, last_reviewed_at_ms, last_verdict, last_reason FROM watch_reviews
    `;
    const keys = new Set(armed.map((candidate) => candidate.key));
    yield* Effect.forEach(
      rows.filter((row) => !keys.has(row.watch_key)),
      (row) => sql`DELETE FROM watch_reviews WHERE watch_key = ${row.watch_key}`,
      { discard: true },
    );
    const previous = new Map(rows.map((row) => [row.watch_key, row]));
    const due = armed
      .map((candidate) => {
        const row = previous.get(candidate.key);
        return {
          candidate,
          row,
          since: Math.max(candidate.armedAtMs, row?.last_reviewed_at_ms ?? 0),
        };
      })
      .filter(({ since }) => now - since >= WATCH_REVIEW_EVERY_MS)
      .toSorted((left, right) => left.since - right.since);
    yield* Effect.forEach(due, ({ candidate, row }) => review(candidate, row), {
      concurrency: REVIEW_CONCURRENCY,
      discard: true,
    });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Watch review sweep failed", { cause })),
    Effect.withSpan("WatchReviewService.reviewDue"),
  );

  // Waits for startup recovery like the other server loops; one sweep at a time.
  yield* forkParked(reviewDue.pipe(Effect.andThen(Effect.sleep(LOOP_INTERVAL)), Effect.forever));

  return WatchReviewService.of({ reviewDue });
});

export const layer = Layer.effect(WatchReviewService, make);
