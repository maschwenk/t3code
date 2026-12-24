import type { CeoBriefContent, CeoBriefOption, CeoBriefVerdict } from "@t3tools/contracts/ceoMode";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  buildLine,
  ceoBriefKey,
  interleaveBacklog,
  isWaitingOnUser,
  recommendsLeavingSettled,
  replySignal,
  SETTLED_TOO_EARLY_DAYS,
  settledTooEarlySignal,
  stalledThread,
} from "./ceoLine.ts";
import { minutesAgo, NOW_MS, runningShell, threadShell } from "./testkit.ts";

const NONE = new Set<ThreadId>();
const NO_SKIPS = new Map<ThreadId, string>();
const NO_BRIEFS = new Map<ThreadId, string>();

const line = (
  threads: Parameters<typeof buildLine>[0]["threads"],
  options: Partial<Omit<Parameters<typeof buildLine>[0], "threads" | "nowMs">> = {},
) =>
  buildLine({
    threads,
    nowMs: NOW_MS,
    settledTooEarly: options.settledTooEarly ?? NONE,
    skipped: options.skipped ?? NO_SKIPS,
    held: options.held ?? NONE,
    leaveSettled: options.leaveSettled ?? NO_BRIEFS,
  });

const ids = (cards: ReturnType<typeof buildLine>) => cards.map((card) => card.shell.id);

/** A finished thread whose run completed `hours` ago and was never opened. */
const finished = (id: string, hours: number) =>
  threadShell(id, {
    latestRunCompletedAt: minutesAgo(hours * 60),
    updatedAt: minutesAgo(hours * 60),
  });

const waiting = (id: string, askedMinutesAgo: number) =>
  threadShell(id, {
    status: "waiting",
    activityRunStatus: "waiting",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`request:${id}`),
      kind: "user_input",
      createdAt: minutesAgo(askedMinutesAgo),
    },
  });

const agentSettled = (
  id: string,
  daysAgo: number,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) =>
  threadShell(id, {
    settledOverride: "settled",
    settledAt: minutesAgo(daysAgo * 24 * 60),
    settlementSource: "agent",
    ...overrides,
  });

describe("the line", () => {
  it("puts threads waiting on the user first, oldest question first, then the rest newest first with one old card after every three new ones", () => {
    const threads = [
      finished("f1", 1),
      waiting("w-new", 5),
      finished("f2", 2),
      finished("f3", 3),
      finished("f4", 4),
      finished("f5", 5),
      waiting("w-old", 50),
      finished("f6", 6),
      finished("f7", 7),
      finished("f8", 8),
    ];
    assert.deepStrictEqual(ids(line(threads)), [
      "w-old",
      "w-new",
      "f1",
      "f2",
      "f3",
      "f8",
      "f4",
      "f5",
      "f6",
      "f7",
    ]);
  });

  it("drains the backlog from its oldest end, one card after every three", () => {
    assert.deepStrictEqual(
      interleaveBacklog([1, 2, 3, 4, 5, 6, 7, 8, 9]),
      [1, 2, 3, 9, 4, 5, 6, 8, 7],
    );
    assert.deepStrictEqual(interleaveBacklog([1, 2, 3]), [1, 2, 3]);
    assert.deepStrictEqual(interleaveBacklog([]), []);
  });

  it("says why each thread is in the line: finished and unseen, or idle after the user looked", () => {
    const unseen = finished("unseen", 2);
    const looked = threadShell("looked", { lastVisitedAt: minutesAgo(30) });
    const [first, second] = line([unseen, looked]);
    assert.strictEqual(first?.shell.id, looked.id);
    assert.strictEqual(first?.reason, "idle");
    assert.strictEqual(second?.reason, "finished");
  });

  it("counts a plan waiting for approval as waiting on the user", () => {
    const plan = threadShell("plan", { interactionMode: "plan", hasActionableProposedPlan: true });
    assert.isTrue(isWaitingOnUser(plan));
    assert.strictEqual(line([plan])[0]?.reason, "waiting");
  });

  it("lets a settle pass on a plan: the thread leaves the line unless the settle looks too early", () => {
    const plan = { interactionMode: "plan", hasActionableProposedPlan: true } as const;
    const byUser = agentSettled("user-plan", 1, { ...plan, settlementSource: "user" });
    const byAgent = agentSettled("agent-plan", 1, plan);
    assert.isFalse(isWaitingOnUser(byUser));
    assert.deepStrictEqual(ids(line([byUser, byAgent])), []);
    const flagged = line([byUser, byAgent], { settledTooEarly: new Set([byAgent.id]) });
    assert.deepStrictEqual(
      flagged.map((card) => [card.shell.id, card.reason]),
      [["agent-plan", "settled_too_early"]],
    );
  });

  it("leaves skipped threads at the end in skip order until the thread changes", () => {
    const a = finished("a", 1);
    const b = finished("b", 2);
    const c = finished("c", 3);
    const skipped = new Map([
      [b.id, ceoBriefKey(b)],
      [a.id, ceoBriefKey(a)],
    ]);
    const cards = line([a, b, c], { skipped });
    assert.deepStrictEqual(ids(cards), ["c", "b", "a"]);
    assert.deepStrictEqual(
      cards.map((card) => card.skipped),
      [false, true, true],
    );

    // A new run is a new state of the thread, so the skip no longer holds.
    const aRanAgain = threadShell("a", {
      latestRunId: RunId.make("run:a2"),
      latestRunCompletedAt: minutesAgo(1),
    });
    assert.deepStrictEqual(ids(line([aRanAgain, b, c], { skipped })), ["a", "c", "b"]);
  });

  it("puts a settled-too-early card whose brief says to leave it settled behind the idle cards, until its thread changes", () => {
    const fresh = finished("fresh", 1);
    const looked = threadShell("looked", {
      latestRunCompletedAt: minutesAgo(300),
      updatedAt: minutesAgo(300),
      lastVisitedAt: minutesAgo(200),
    });
    const kept = agentSettled("kept", 0, { latestRunCompletedAt: minutesAgo(120) });
    const passed = finished("passed", 2);
    const threads = [fresh, looked, kept, passed];
    const settledTooEarly = new Set([kept.id]);
    const skipped = new Map([[passed.id, ceoBriefKey(passed)]]);
    assert.deepStrictEqual(ids(line(threads, { settledTooEarly, skipped })), [
      "fresh",
      "kept",
      "looked",
      "passed",
    ]);

    // Only a settled-too-early card moves; settling a finished one is still a decision.
    const leaveSettled = new Map([
      [kept.id, ceoBriefKey(kept)],
      [fresh.id, ceoBriefKey(fresh)],
    ]);
    assert.deepStrictEqual(ids(line(threads, { settledTooEarly, skipped, leaveSettled })), [
      "fresh",
      "looked",
      "kept",
      "passed",
    ]);

    // A brief written for an earlier state of the thread no longer counts.
    const ranAgain = { ...kept, latestRunId: RunId.make("run:kept2") };
    assert.deepStrictEqual(
      ids(line([fresh, looked, ranAgain, passed], { settledTooEarly, skipped, leaveSettled })),
      ["fresh", "kept", "looked", "passed"],
    );
  });

  it("keeps a thread with an action in its undo window off the line", () => {
    const a = finished("a", 1);
    const b = finished("b", 2);
    assert.deepStrictEqual(ids(line([a, b], { held: new Set([a.id]) })), ["b"]);
  });
});

describe("what the line hides", () => {
  it("hides a running thread", () => {
    assert.deepStrictEqual(ids(line([runningShell(finished("a", 1), "run:a2")])), []);
  });

  it("hides a snoozed thread until it wakes", () => {
    const snoozed = threadShell("snoozed", { snoozedUntil: minutesAgo(-30) });
    const woke = threadShell("woke", { snoozedUntil: minutesAgo(5) });
    assert.deepStrictEqual(ids(line([snoozed, woke])), ["woke"]);
  });

  it("hides a quiet scheduled run, unless the run shown in its place is still unseen", () => {
    const quiet = (id: string, visitedMinutesAgo: number) =>
      threadShell(id, {
        latestRunId: RunId.make(`run:${id}:check`),
        latestRunCompletedAt: minutesAgo(1),
        lastVisitedAt: minutesAgo(visitedMinutesAgo),
        quietRun: {
          runId: RunId.make(`run:${id}:check`),
          shownRun: {
            runId: RunId.make(`run:${id}`),
            status: "completed",
            requestedAt: "2026-12-10T10:00:00.000Z",
            completedAt: "2026-12-10T11:00:00.000Z",
          },
        },
      });
    const seen = quiet("seen", 60);
    const unseen = quiet("unseen", 6 * 60);
    const cards = line([seen, unseen]);
    assert.deepStrictEqual(ids(cards), ["unseen"]);
    assert.strictEqual(cards[0]?.reason, "finished");
    // It is dated by the run the user would see, not the quiet check-in.
    assert.strictEqual(
      cards[0]?.sinceMs,
      DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-10T11:00:00.000Z")),
    );
  });

  it("hides a thread that resumes by itself after a usage limit", () => {
    const resuming = threadShell("resuming", {
      limitRecovery: {
        runId: RunId.make("run:resuming"),
        resetAt: "2026-12-10T16:00:00.000Z",
        autoResume: true,
      },
    });
    assert.deepStrictEqual(ids(line([resuming])), []);
  });

  it("hides subagents, archived threads and threads the user settled", () => {
    const subagent = threadShell("child", {
      lineage: {
        rootThreadId: ThreadId.make("parent"),
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
    });
    const archived = threadShell("archived", { archivedAt: minutesAgo(10) });
    const settled = threadShell("settled", {
      settledOverride: "settled",
      settledAt: minutesAgo(10),
      settlementSource: "user",
    });
    assert.deepStrictEqual(ids(line([subagent, archived, settled])), []);
  });

  it("hides a thread handed off to another machine, which runs it and takes its messages", () => {
    const handoff = {
      handoffId: "handoff-1",
      environmentId: EnvironmentId.make("environment:laptop"),
      label: "Laptop",
    };
    const departing = threadShell("departing", { handoff: { state: "departing", ...handoff } });
    const departed = threadShell("departed", {
      handoff: { state: "departed", ...handoff, threadId: ThreadId.make("remote") },
    });
    // A handoff still waiting for the thread's turn to end leaves it here until then.
    const waiting = threadShell("waiting", { handoff: { state: "pending", ...handoff } });
    assert.deepStrictEqual(ids(line([departing, departed, waiting])), ["waiting"]);
  });

  it("hides a thread that never ran", () => {
    assert.strictEqual(
      stalledThread(threadShell("new", { latestRunId: null }), NOW_MS, false),
      null,
    );
  });
});

describe("settled too early", () => {
  it("flags an agent's settle with an open pull request", () => {
    const shell = agentSettled("pr", 1, {
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/app",
          number: 12,
          url: "https://github.com/acme/app/pull/12",
          source: "agent",
          linkedAt: "2026-12-09T10:00:00.000Z",
          snapshot: {
            state: "open",
            title: "Fix the retry",
            headBranch: "fix-retry",
            baseBranch: "main",
            isDraft: true,
            updatedAt: null,
            syncedAt: "2026-12-09T10:00:00.000Z",
          },
          stack: null,
        },
      ],
    });
    assert.strictEqual(
      settledTooEarlySignal({ shell, nowMs: NOW_MS, reply: replySignal("Done.") }),
      "open_pull_request",
    );
  });

  it("flags an agent's settle whose last reply asks something or promises a follow-up", () => {
    const shell = agentSettled("asks", 2);
    assert.strictEqual(
      settledTooEarlySignal({
        shell,
        nowMs: NOW_MS,
        reply: replySignal("Pushed it. Want me to merge?"),
      }),
      "asks",
    );
    assert.strictEqual(
      settledTooEarlySignal({
        shell,
        nowMs: NOW_MS,
        reply: replySignal("Opened the PR. I'll check CI once it merges."),
      }),
      "promises",
    );
    assert.strictEqual(
      settledTooEarlySignal({ shell, nowMs: NOW_MS, reply: replySignal("All done, tests pass.") }),
      null,
    );
  });

  it("hears a promise only in the agent's own words about more work, not in a finished report", () => {
    assert.strictEqual(
      replySignal("Merged and released. Production looked healthy after the deploy."),
      null,
    );
    assert.strictEqual(
      replySignal("Done. The follow-up notes and next steps are in the PR."),
      null,
    );
    assert.strictEqual(
      replySignal("Merged. I'll check the dashboard after the deploy."),
      "promises",
    );
    assert.strictEqual(
      replySignal("Tests pass. Next, I will rerun the nightly suite."),
      "promises",
    );
    assert.strictEqual(replySignal("Rolled back. I will not retry it."), null);
  });

  it("reads a brief as leaving the thread settled only when its pick settles and sends nothing", () => {
    const option = (
      after: CeoBriefOption["after"],
      messageToThread: string | null,
    ): CeoBriefOption => ({
      label: "Pick",
      messageToThread,
      after,
      snoozeUntil: null,
      outsideEffect: null,
    });
    const brief = (
      options: ReadonlyArray<CeoBriefOption>,
      recommended: number | null,
      verdict: CeoBriefVerdict,
    ): CeoBriefContent => ({
      verdict,
      confidence: "high",
      headline: "Merged and released.",
      needs: "nothing",
      pendingQuestion: null,
      options,
      recommended,
      spokenText: "Merged and released.",
      snoozeUntil: null,
      wakeReason: null,
      looseEnds: [],
      factsDigest: "",
      unverified: [],
    });
    assert.isTrue(recommendsLeavingSettled(brief([option("settle", null)], 0, "settle")));
    // The pick decides, even when the verdict disagrees with it.
    assert.isTrue(recommendsLeavingSettled(brief([option("settle", null)], 0, "unsettle")));
    assert.isFalse(
      recommendsLeavingSettled(brief([option("settle", "Close the pull request.")], 0, "settle")),
    );
    assert.isFalse(recommendsLeavingSettled(brief([option("keep", null)], 0, "settle")));
    assert.isTrue(recommendsLeavingSettled(brief([], null, "settle")));
    assert.isFalse(recommendsLeavingSettled(brief([], null, "unsettle")));
  });

  it("ignores question marks inside code and links", () => {
    assert.strictEqual(
      replySignal("Fixed. See https://example.test/run?id=4 and `matches?()`."),
      null,
    );
  });

  it("flags an auto-settle rule's settle like an agent's, since the user did not make it", () => {
    const reply = "Should I also update the docs?";
    for (const settlementSource of ["auto_inactivity", "auto_pull_request_merged"] as const) {
      const shell = agentSettled(settlementSource, 1, { settlementSource });
      assert.strictEqual(
        settledTooEarlySignal({ shell, nowMs: NOW_MS, reply: replySignal(reply) }),
        "asks",
        settlementSource,
      );
    }
  });

  it("never flags the user's own settle, one with no recorded source, or one older than a week", () => {
    const reply = "Should I also update the docs?";
    const byUser = agentSettled("user", 1, { settlementSource: "user" });
    const unknown = agentSettled("unknown", 1, { settlementSource: null });
    const old = agentSettled("old", SETTLED_TOO_EARLY_DAYS + 1);
    for (const shell of [byUser, unknown, old]) {
      assert.strictEqual(
        settledTooEarlySignal({ shell, nowMs: NOW_MS, reply: replySignal(reply) }),
        null,
      );
    }
  });

  it("dates a flagged settled thread by when its work finished, so a batch of settles can't jump ahead", () => {
    const fresh = finished("fresh", 1);
    // An auto-settle rule settled it five minutes ago, three days after its run finished.
    const batch = agentSettled("batch", 0, {
      settledAt: minutesAgo(5),
      settlementSource: "auto_inactivity",
      latestRunCompletedAt: minutesAgo(3 * 24 * 60),
      updatedAt: minutesAgo(5),
    });
    const cards = line([batch, fresh], { settledTooEarly: new Set([batch.id]) });
    assert.deepStrictEqual(ids(cards), ["fresh", "batch"]);
    assert.strictEqual(cards[1]?.sinceMs, NOW_MS - 3 * 24 * 60 * 60_000);
  });

  it("puts a flagged settled thread in the line and leaves other settled threads out", () => {
    const flagged = agentSettled("flagged", 1);
    const other = agentSettled("other", 1);
    const cards = line([flagged, other], { settledTooEarly: new Set([flagged.id]) });
    assert.deepStrictEqual(ids(cards), ["flagged"]);
    assert.strictEqual(cards[0]?.reason, "settled_too_early");
  });
});

describe("the brief key", () => {
  it("changes when the thread gets a new run, a question or a settle, and only then", () => {
    const shell = finished("a", 1);
    const key = ceoBriefKey(shell);
    assert.strictEqual(ceoBriefKey({ ...shell, lastVisitedAt: minutesAgo(1) }), key);
    assert.notStrictEqual(ceoBriefKey({ ...shell, latestRunId: RunId.make("run:a2") }), key);
    assert.notStrictEqual(ceoBriefKey(waiting("a", 1)), key);
    assert.notStrictEqual(ceoBriefKey({ ...shell, settledOverride: "settled" }), key);
  });
});
