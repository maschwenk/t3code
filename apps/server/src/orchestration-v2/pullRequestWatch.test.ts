import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestCheck, PullRequestComment } from "@t3tools/contracts/pullRequest";
import { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import { assert, describe, it } from "@effect/vitest";
import { offerablePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";
import * as DateTime from "effect/DateTime";

import {
  PULL_REQUEST_WATCH_VERDICT_LOOKBACK_MS,
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  type PullRequestStanding,
  evaluatePullRequestWatch as evaluate,
  pullRequestReviewers,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";

// These cases read the head once or at one moment, so the no-checks notice never comes due.
const evaluatePullRequestWatch = (
  ...args: Parameters<typeof evaluate> extends [...infer Head, number] ? Head : never
) => evaluate(...args, 0);

const STARTED = "2026-10-02T12:00:00.000Z";

const watch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  ...overrides,
});

const run = (id: number) => `https://github.com/o/r/actions/runs/${id}`;

const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: `https://ci.example/${name}`,
});

type Detail = Parameters<typeof evaluatePullRequestWatch>[1];

const capabilities = (checksAlwaysReport: boolean): Detail["capabilities"] => ({
  diff: true,
  comment: true,
  actions: [],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  checksAlwaysReport,
});

const detail = (overrides: Partial<Detail> = {}): Detail => ({
  capabilities: capabilities(true),
  headSha: "aaaaaaaaaa",
  checks: [check("lint", "success"), check("test", "pending")],
  mergeability: "mergeable",
  viewer: "agent-user",
  author: { login: "agent-user", name: null, avatarUrl: null },
  ...overrides,
});

const remark = (
  login: string,
  createdAt: string,
  body = "Please rename this.",
): PullRequestComment => ({
  id: `${login}-${createdAt}`,
  kind: "review-comment",
  author: { login, name: null, avatarUrl: null },
  body,
  createdAt,
  url: `https://github.com/o/r/pull/1#${login}`,
  path: "src/index.ts",
  reviewState: null,
});

const noRemarks: ReadonlyArray<PullRequestComment> = [];

/** Prose that ends past the part of a comment a wake shows. */
const LONG = "This describes what was checked, commit by commit. ".repeat(6).trim();
const APPROVED = { kind: "review", reviewState: "APPROVED" } as const;

const review = (login: string, createdAt: string, reviewState: string): PullRequestComment => ({
  id: `${login}-${reviewState}-${createdAt}`,
  kind: "review",
  author: { login, name: null, avatarUrl: null },
  body: "",
  createdAt,
  url: null,
  path: null,
  reviewState,
});

const standing = (overrides: Partial<PullRequestStanding> = {}): PullRequestStanding => ({
  baseBranch: "main",
  isDraft: false,
  mergeability: "mergeable",
  reviewDecision: "review-required",
  reviewers: { approved: [], changesRequested: [] },
  ...overrides,
});

const wakeText = (report: ReturnType<typeof evaluate>, overrides: Partial<PullRequestStanding>) =>
  pullRequestWatchMessage({
    number: 278,
    url: "https://github.com/o/r/pull/278",
    headSha: "d2bcd96b8e",
    report,
    standing: standing(overrides),
  }).text;

const codeRabbitReply = (status: string, action = "Action performed") =>
  `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated reply by CodeRabbit -->
<!-- CodeRabbit review command invocation: test -->
<details>
<summary>${action}</summary>
<dl>
<dd>
<br>

${status}

> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.

</dd>
</dl>
</details>`;

describe("evaluatePullRequestWatch", () => {
  it.each(["pending"] as const)("reports a required rebase once with %s CI", (status) => {
    const blocked = detail({
      mergeability: "unknown",
      rebaseRequired: true,
      checks: [check("test", status)],
    });
    const first = evaluatePullRequestWatch(watch(), blocked, noRemarks);
    assert.include(
      first.changes.map((change) => change.kind),
      "needs-rebase",
    );
    assert.deepEqual(evaluatePullRequestWatch(first.next, blocked, noRemarks).changes, []);
    const unknown = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: undefined },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(unknown.next, blocked, noRemarks).changes, []);
    const clean = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: false },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(clean.next, blocked, noRemarks).changes, [
      { kind: "needs-rebase" },
    ]);
    assert.include(
      evaluatePullRequestWatch(
        first.next,
        { ...blocked, headSha: "bbbbbbbbbb" },
        noRemarks,
      ).changes.map((change) => change.kind),
      "needs-rebase",
    );
    const pushedChecking = evaluatePullRequestWatch(
      first.next,
      { ...blocked, headSha: "bbbbbbbbbb", rebaseRequired: undefined },
      noRemarks,
    );
    assert.deepEqual(pushedChecking.changes, []);
    assert.isUndefined(pushedChecking.next.rebaseRequired);
    assert.include(
      evaluatePullRequestWatch(
        pushedChecking.next,
        { ...blocked, headSha: "bbbbbbbbbb", rebaseRequired: true },
        noRemarks,
      ).changes.map((change) => change.kind),
      "needs-rebase",
    );
  });

  it.each([false])("baselines already-passed checks (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, noRemarks);
    assert.deepEqual(baseline.changes, []);
    assert.equal(baseline.next.headSha, green.headSha);
    assert.isTrue(baseline.next.passed);
    assert.deepEqual(baseline.next.passedChecks, ["test"]);
    assert.isFalse(baseline.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, noRemarks).changes, []);

    const pending = evaluatePullRequestWatch(
      baseline.next,
      detail({ checks: [{ ...check("test", "pending"), required }] }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    const failed = evaluatePullRequestWatch(
      pending.next,
      detail({ checks: [{ ...check("test", "failure"), required }] }),
      noRemarks,
    );
    assert.equal(failed.changes[0]?.kind, "checks-failed");
    const passed = evaluatePullRequestWatch(failed.next, green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required }]);
    assert.deepEqual(
      evaluatePullRequestWatch(passed.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks).changes,
      [{ kind: "checks-passed", count: 1, required }],
    );
  });

  it.each([false])("reports CI that passes during registration once (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    for (const awaitingBaseline of ["all", "checks"] as const) {
      const first = evaluatePullRequestWatch(
        watch({ awaitingBaseline, checksPending: true }),
        green,
        noRemarks,
      );
      assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required }]);
      assert.isFalse(first.next.checksPending);
      assert.deepEqual(evaluatePullRequestWatch(first.next, green, noRemarks).changes, []);
    }
  });

  it("baselines existing failures and conflicts, then reports new ones", () => {
    const broken = detail({
      checks: [check("lint", "failure"), check("test", "pending")],
      mergeability: "conflicting",
      rebaseRequired: true,
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      broken,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    assert.deepEqual(baseline.next.failedChecks, ["lint"]);
    assert.isFalse(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.isTrue(baseline.next.rebaseRequired);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, broken, noRemarks).changes, []);

    const failed = evaluatePullRequestWatch(
      baseline.next,
      { ...broken, checks: [check("lint", "failure"), check("test", "failure")] },
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
      {
        kind: "checks-finished",
        passed: 0,
        failing: [check("lint", "failure"), check("test", "failure")],
      },
    ]);
    const clean = evaluatePullRequestWatch(
      failed.next,
      detail({ rebaseRequired: false }),
      noRemarks,
    );
    assert.deepEqual(clean.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, broken, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "conflicting" },
      { kind: "needs-rebase" },
    ]);
  });

  it("reports failures on the first read only when CI was pending at the start", () => {
    const red = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    const pending = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      red,
      noRemarks,
    );
    assert.deepEqual(pending.changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
    ]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        pending.next,
        detail({ checks: [check("lint", "failure"), check("test", "success")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-finished", passed: 1, failing: [check("lint", "failure")] }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all", checksPending: false }),
        red,
        noRemarks,
      ).changes,
      [],
    );

    // A read the host could not finish keeps the baseline and must keep the seed with it.
    const placeholder = { ...check("Workflow approval status", "pending"), placeholder: true };
    const incomplete = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      detail({ checks: [check("lint", "success"), placeholder] }),
      noRemarks,
    );
    assert.deepEqual(incomplete.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(
        incomplete.next,
        detail({ checks: [check("lint", "success"), check("gated", "failure")] }),
        noRemarks,
      ).changes,
      [
        { kind: "checks-failed", failed: [check("gated", "failure")] },
        { kind: "checks-finished", passed: 1, failing: [check("gated", "failure")] },
      ],
    );
  });

  it("reports remarks after the watch started while baselining checks and conflicts", () => {
    const green = detail({
      checks: [check("test", "success")],
      mergeability: "conflicting",
    });
    const comments = [
      remark("reviewer", "2026-10-02T11:00:00Z"),
      remark("reviewer", "2026-10-02T12:06:00Z"),
    ];
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, comments);
    assert.deepEqual(baseline.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.isTrue(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.equal(baseline.next.wakes, 1);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, comments).changes, []);
  });

  it.each(["success"] as const)(
    "reports %s on checks that appear after a first read without any",
    (status) => {
      const empty = evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all" }),
        detail({ checks: [] }),
        noRemarks,
      );
      assert.deepEqual(empty.changes, []);
      assert.isUndefined(empty.next.awaitingBaseline);
      assert.isTrue(empty.next.checksPending);
      assert.deepEqual(
        evaluatePullRequestWatch(empty.next, detail({ checks: [check("test", status)] }), noRemarks)
          .changes,
        status === "success"
          ? [{ kind: "checks-passed", count: 1, required: false }]
          : [{ kind: "checks-failed", failed: [check("test", "failure")] }],
      );
    },
  );

  it("reports pending advisory checks finishing after a required-check baseline", () => {
    const initial = detail({
      checks: [{ ...check("test", "success"), required: true }, check("bot", "pending")],
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      initial,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    const settled = evaluatePullRequestWatch(
      baseline.next,
      {
        ...initial,
        checks: [initial.checks[0]!, check("bot", "success")],
      },
      noRemarks,
    );
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        settled.next,
        {
          ...initial,
          checks: [initial.checks[0]!, check("bot", "success")],
        },
        noRemarks,
      ).changes,
      [],
    );
  });

  it("tells of a job held for a deployment review, and once more when the other checks pass", () => {
    const deploy = { ...check("deploy", "action-required"), url: `${run(1)}/job/2` };
    const running = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, [{ kind: "checks-awaiting-approval", checks: [deploy] }]);

    // A read that misses the hold keeps the wake owed.
    const omitted = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(omitted.changes, []);
    // A queued workflow is listed under its own name until its jobs start.
    const queued = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("CI", "pending"), deploy] }),
      noRemarks,
    );
    const started = evaluatePullRequestWatch(
      queued.next,
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    assert.deepEqual(started.changes, []);
    const held = detail({ checks: [check("test", "success"), deploy] });
    for (const before of [running, omitted, started]) {
      const settled = evaluatePullRequestWatch(before.next, held, noRemarks);
      assert.deepEqual(settled.changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: [deploy] },
      ]);
      assert.isFalse(settled.next.checksPending);
      assert.deepEqual(evaluatePullRequestWatch(settled.next, held, noRemarks).changes, []);
      // A rerun during the same hold is not more news.
      const rerun = evaluatePullRequestWatch(
        settled.next,
        detail({ checks: [check("test", "pending"), deploy] }),
        noRemarks,
      );
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, held, noRemarks).changes, []);
    }

    // CI that registers after the hold, or fails and is fixed during it, owes the same wake.
    const alone = evaluatePullRequestWatch(watch(), detail({ checks: [deploy] }), noRemarks);
    const failing = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [check("test", "failure"), deploy] }),
      noRemarks,
    );
    const late = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    for (const before of [late, failing]) {
      assert.deepEqual(evaluatePullRequestWatch(before.next, held, noRemarks).changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: [deploy] },
      ]);
    }

    // CI can finish between reads, right after a push or as another job is held.
    const pushed = { headSha: "bbbbbbbbbb", checks: [check("test", "success"), deploy] };
    const preview = { ...check("preview", "action-required"), url: `${run(1)}/job/3` };
    const both = { checks: [check("test", "success"), deploy, preview] };
    for (const [read, holds] of [
      [pushed, [deploy]],
      [both, [deploy, preview]],
    ] as const) {
      assert.deepEqual(evaluatePullRequestWatch(alone.next, detail(read), noRemarks).changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: holds },
      ]);
    }

    // An optional hold, or its job after approval, leaves the required checks to pass alone.
    const required = { ...check("test", "success"), required: true };
    for (const status of ["action-required", "pending"] as const) {
      const optional = { checks: [required, check("lint", "pending"), { ...deploy, status }] };
      const passed = evaluatePullRequestWatch(running.next, detail(optional), noRemarks);
      assert.deepEqual(passed.changes[0], { kind: "checks-passed", count: 1, required: true });
      // The same required checks are not told twice when the owed check goes away.
      const gone = detail({ checks: [required, deploy] });
      assert.deepEqual(evaluatePullRequestWatch(passed.next, gone, noRemarks).changes, []);
      // The deploy stays owed through a read that misses it.
      const missed = evaluatePullRequestWatch(
        passed.next,
        detail({ checks: [required] }),
        noRemarks,
      );
      const deployed = detail({ checks: [required, { ...deploy, status: "success" }] });
      assert.deepEqual(missed.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(missed.next, deployed, noRemarks).changes, [
        { kind: "checks-passed", count: 2, required: false },
      ]);
    }
    const gated = detail({ checks: [required, { ...deploy, required: true }] });
    const blocked = evaluatePullRequestWatch(alone.next, gated, noRemarks);
    assert.deepEqual(blocked.changes, []);
  });

  it("tells of each held job in one workflow run, and keeps a hold that a read misses", () => {
    const job = (name: string, status: PullRequestCheck["status"], id: number) => ({
      ...check(name, status),
      url: `${run(1)}/job/${id}`,
    });
    const test = job("test", "success", 1);
    const staging = job("deploy-staging", "action-required", 2);
    const first = evaluatePullRequestWatch(watch(), detail({ checks: [test, staging] }), noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [staging] }]);

    // Older versions saved the run URL for a held job.
    const legacy = evaluatePullRequestWatch(
      { ...first.next, awaitingApproval: [run(1)] },
      detail({ checks: [test, staging] }),
      noRemarks,
    );
    assert.deepEqual(legacy.changes, []);
    assert.deepEqual(legacy.next.awaitingApproval, first.next.awaitingApproval);

    const missed = evaluatePullRequestWatch(first.next, detail({ checks: [test] }), noRemarks);
    assert.deepEqual(missed.changes, []);
    assert.isFalse(missed.next.passed);

    const deployed = job("deploy-staging", "success", 2);
    const production = job("deploy-production", "action-required", 3);
    // Approving the first hold early keeps the wake owed for the checks still running.
    const lint = (status: PullRequestCheck["status"]) => ({ ...job("lint", status, 9), url: null });
    let early = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [lint("pending"), staging] }),
      noRemarks,
    );
    early = evaluatePullRequestWatch(
      early.next,
      detail({ checks: [lint("pending"), deployed] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, []);
    early = evaluatePullRequestWatch(
      early.next,
      detail({ checks: [lint("success"), deployed, production] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, [
      { kind: "checks-passed", count: 2, required: false },
      { kind: "checks-awaiting-approval", checks: [production] },
    ]);
    const second = detail({ checks: [test, deployed, production] });
    const next = evaluatePullRequestWatch(missed.next, second, noRemarks);
    assert.deepEqual(next.changes, [
      { kind: "checks-passed", count: 2, required: false },
      { kind: "checks-awaiting-approval", checks: [production] },
    ]);
    const done = detail({ checks: [test, deployed, { ...production, status: "success" }] });
    assert.deepEqual(evaluatePullRequestWatch(next.next, done, noRemarks).changes, [
      { kind: "checks-passed", count: 3, required: false },
    ]);
  });

  it("reports each workflow awaiting approval once, even across incomplete reads", () => {
    const bot = check("bot", "success");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [bot, approval] });
    const first = evaluatePullRequestWatch(watch(), gated, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    // GitHub's approval read can answer empty while the rest of the checks read fine.
    const missing = evaluatePullRequestWatch(first.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(missing.changes, []);
    assert.isFalse(missing.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(missing.next, gated, noRemarks).changes, []);
    const later = { ...check("Preview", "action-required"), url: run(2) };
    const another = { ...approval, url: run(3) };
    const batch = detail({ checks: [approval, later, another, later] });
    const more = evaluatePullRequestWatch(missing.next, batch, noRemarks);
    assert.deepEqual(more.changes, [
      { kind: "checks-awaiting-approval", checks: [later, another] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(more.next, batch, noRemarks).changes, []);

    const unnamed = { ...check("Docs", "action-required"), url: null };
    const named = detail({ checks: [bot, unnamed] });
    const alone = evaluatePullRequestWatch(watch(), named, noRemarks);
    assert.deepEqual(alone.changes, [{ kind: "checks-awaiting-approval", checks: [unnamed] }]);
    const placeholder = { ...unnamed, name: "Workflow approval status", placeholder: true };
    const unlisted = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [bot, placeholder] }),
      noRemarks,
    );
    assert.deepEqual(unlisted.changes, []);
    assert.isFalse(unlisted.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(unlisted.next, named, noRemarks).changes, []);
    const dropped = evaluatePullRequestWatch(alone.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(dropped.changes, []);
    assert.isFalse(dropped.next.passed);
    assert.deepEqual(dropped.next.awaitingApproval, [unnamed.name]);
    assert.deepEqual(evaluatePullRequestWatch(dropped.next, named, noRemarks).changes, []);
    const namedPending = evaluatePullRequestWatch(
      dropped.next,
      detail({
        checks: [
          { ...bot, required: true },
          { ...unnamed, status: "pending" },
        ],
      }),
      noRemarks,
    );
    assert.deepEqual(namedPending.changes, []);
    assert.isFalse(namedPending.next.passed);
    const namedDone = detail({ checks: [bot, { ...unnamed, status: "success" }] });
    const namedFinished = evaluatePullRequestWatch(namedPending.next, namedDone, noRemarks);
    assert.deepEqual(namedFinished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(namedFinished.next.awaitingApproval, []);
    assert.deepEqual(
      evaluatePullRequestWatch(namedFinished.next, namedDone, noRemarks).changes,
      [],
    );
    const pushed = detail({ headSha: "bbbbbbbbbb", checks: [bot] });
    assert.deepEqual(evaluatePullRequestWatch(missing.next, pushed, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: false },
    ]);

    // Approved, the run's jobs carry their own names under the run's URL.
    const job = { ...check("lint", "success"), url: `${run(1)}/job/7` };
    const pending = { ...check("test", "pending"), url: `${run(1)}/job/8` };
    const required = { ...bot, required: true };
    const gatedRequired = detail({ checks: [required, approval] });
    const running = evaluatePullRequestWatch(
      evaluatePullRequestWatch(watch(), gatedRequired, noRemarks).next,
      detail({ checks: [required, job, pending] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, []);
    assert.isFalse(running.next.passed);
    assert.deepEqual(running.next.awaitingApproval, [`${run(1)}/`]);
    const overlap = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [required, job, { ...pending, url: `${run(2)}/job/9` }] }),
      noRemarks,
    );
    assert.deepEqual(overlap.changes, []);
    assert.isFalse(overlap.next.passed);
    assert.deepEqual(overlap.next.awaitingApproval, [`${run(1)}/`]);
    const unlinked = evaluatePullRequestWatch(
      overlap.next,
      detail({ checks: [required, job, { ...pending, url: null }] }),
      noRemarks,
    );
    assert.deepEqual(unlinked.changes, []);
    assert.isFalse(unlinked.next.passed);
    assert.deepEqual(unlinked.next.awaitingApproval, [`${run(1)}/`]);
    const advisory = evaluatePullRequestWatch(
      unlinked.next,
      detail({ checks: [required, job, { ...pending, url: "https://ci.example/test" }] }),
      noRemarks,
    );
    assert.deepEqual(advisory.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(advisory.next.awaitingApproval, []);
    const completed = detail({ checks: [required, job, { ...pending, status: "success" }] });
    const finished = evaluatePullRequestWatch(unlinked.next, completed, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(finished.next.awaitingApproval, []);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, completed, noRemarks).changes, []);

    const done = evaluatePullRequestWatch(missing.next, detail({ checks: [bot, job] }), noRemarks);
    assert.deepEqual(done.changes, [{ kind: "checks-passed", count: 2, required: false }]);
  });

  it("reports each failure at once, even while another check never finishes", () => {
    const bot = check("CodeRabbit", "pending");
    const first = detail({ checks: [check("lint", "failure"), check("test", "pending"), bot] });
    const lint = evaluatePullRequestWatch(watch(), first, noRemarks);
    assert.deepEqual(lint.changes, [{ kind: "checks-failed", failed: [check("lint", "failure")] }]);
    assert.deepEqual(evaluatePullRequestWatch(lint.next, first, noRemarks).changes, []);

    const second = detail({ checks: [check("lint", "failure"), check("test", "failure"), bot] });
    const test = evaluatePullRequestWatch(lint.next, second, noRemarks);
    assert.deepEqual(test.changes, [{ kind: "checks-failed", failed: [check("test", "failure")] }]);

    const rerun = evaluatePullRequestWatch(test.next, first, noRemarks);
    assert.equal(evaluatePullRequestWatch(rerun.next, second, noRemarks).changes.length, 1);

    const pushed = detail({ ...second, headSha: "bbbbbbbbbb" });
    assert.equal(evaluatePullRequestWatch(test.next, pushed, noRemarks).changes.length, 1);

    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [approval, check("lint", "failure")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), gated, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "checks-awaiting-approval", checks: [approval] },
    ]);
  });

  it("reports passed once the required checks pass, whatever the others do", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const green = detail({
      checks: [required("test", "success"), required("lint", "success"), check("bot", "pending")],
    });
    const passed = evaluatePullRequestWatch(watch(), green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(passed.next, green, noRemarks).changes, []);

    const plain = detail({ checks: [check("test", "success"), check("bot", "pending")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), plain, noRemarks).changes, []);
  });

  // regression: #32276 a pending read on the same head forgot the pass already told
  it.each([false, true])(
    "checks passing again after a pending read is not news (required: %s)",
    (required) => {
      const at = (status: PullRequestCheck["status"]) =>
        detail({ checks: [{ ...check("test", status), required }] });
      const passed = evaluatePullRequestWatch(watch(), at("success"), noRemarks);
      assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required }]);
      const rerun = evaluatePullRequestWatch(passed.next, at("pending"), noRemarks);
      assert.deepEqual(rerun.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, at("success"), noRemarks).changes, []);
    },
  );

  // regression: #23712 required checks woke the agent early and the rest finishing never did
  it("wakes again when the other checks finish after the required ones passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const early = detail({
      checks: [required("test", "success"), check("e2e", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const done = detail({
      checks: [required("test", "success"), check("e2e", "success")],
    });
    const final = evaluatePullRequestWatch(first.next, done, noRemarks);
    assert.deepEqual(
      final.changes.map((change) => change.kind),
      ["checks-passed"],
    );
    assert.deepEqual(evaluatePullRequestWatch(final.next, done, noRemarks).changes, []);
    // A later advisory job running and passing is not more news.
    const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
    const churn = evaluatePullRequestWatch(final.next, botPending, noRemarks);
    assert.deepEqual(churn.changes, []);
    const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

    // A pending check that turns required on the next read still finishes with one wake.
    const promoted = detail({
      checks: [required("test", "success"), required("e2e", "success")],
    });
    const gated = evaluatePullRequestWatch(first.next, promoted, noRemarks);
    assert.deepEqual(gated.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(gated.next, promoted, noRemarks).changes, []);

    // Nothing else was pending when the required ones passed, so nothing more is owed.
    const green = evaluatePullRequestWatch(watch(), done, noRemarks);
    assert.deepEqual(green.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(green.next, botDone, noRemarks).changes, []);
  });

  // regression: #30530 a failure told while other checks ran left the agent waiting for them forever
  it.each([true])(
    "wakes once when the other checks finish after one failed (required: %s)",
    (required) => {
      const gated = (name: string, status: PullRequestCheck["status"]) => ({
        ...check(name, status),
        required,
      });
      const labels = gated("labels", "failure");
      const running = detail({
        checks: [labels, gated("test", "pending"), gated("docs", "pending")],
      });
      const failure = evaluatePullRequestWatch(watch(), running, noRemarks);
      assert.deepEqual(failure.changes, [{ kind: "checks-failed", failed: [labels] }]);
      assert.deepEqual(evaluatePullRequestWatch(failure.next, running, noRemarks).changes, []);

      const done = detail({ checks: [labels, gated("test", "success"), gated("docs", "skipped")] });
      const finished = evaluatePullRequestWatch(failure.next, done, noRemarks);
      assert.deepEqual(finished.changes, [
        { kind: "checks-finished", passed: 1, failing: [labels] },
      ]);
      assert.equal(
        pullRequestWatchMessage({
          number: 1,
          url: "https://github.com/o/r/pull/1",
          headSha: finished.next.headSha,
          report: finished,
          standing: standing(),
        }).notification.outcome,
        "failed",
      );
      assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

      // A later job running and passing is not more news.
      const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
      const churn = evaluatePullRequestWatch(finished.next, botPending, noRemarks);
      assert.deepEqual(churn.changes, []);
      const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
      assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

      // A watch started after the failure is still owed the news that the rest finished.
      const late = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), running, noRemarks);
      assert.deepEqual(late.changes, []);
      assert.deepEqual(
        evaluatePullRequestWatch(late.next, done, noRemarks).changes,
        finished.changes,
      );
    },
  );

  it("wakes when a rerun finishes while another failure still blocks the checks", () => {
    const labels = check("labels", "failure");
    const test = check("test", "failure");
    const both = detail({ checks: [labels, test] });
    // Nothing else ran when these failed, so their own wake is the last word.
    const failed = evaluatePullRequestWatch(watch(), both, noRemarks);
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [labels, test] }]);
    assert.deepEqual(evaluatePullRequestWatch(failed.next, both, noRemarks).changes, []);

    const rerun = evaluatePullRequestWatch(
      failed.next,
      detail({ checks: [labels, check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(rerun.changes, []);
    const recovered = detail({ checks: [labels, check("test", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    // A rerun that starts and ends between two reads is the same news.
    assert.deepEqual(evaluatePullRequestWatch(failed.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    const pushed = detail({ ...recovered, headSha: "bbbbbbbbbb" });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, pushed, noRemarks).changes, [
      { kind: "checks-failed", failed: [labels] },
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);
  });

  // A check that started and finished between reads left the agent waiting on a watch that never woke.
  it("reports passed once more for a check that shows up already passed where none is required", () => {
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const both = detail({ checks: [check("test", "success"), check("e2e", "success")] });
    const second = evaluatePullRequestWatch(first.next, both, noRemarks);
    assert.deepEqual(second.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    // regression: #16208 a check list that varies between reads must not wake again and again
    const flipped = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(flipped.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(flipped.next, both, noRemarks).changes, []);

    // Advisory names told earlier do not hide a check that later turns required.
    const required = (name: string) => ({ ...check(name, "success"), required: true });
    const promoted = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [required("test"), check("e2e", "success")] }),
      noRemarks,
    );
    assert.deepEqual(promoted.changes, []);
    const gated = detail({
      checks: [required("test"), required("e2e"), check("deploy", "pending")],
    });
    assert.deepEqual(evaluatePullRequestWatch(promoted.next, gated, noRemarks).changes, [
      { kind: "checks-passed", count: 2, required: true },
    ]);
  });

  it("reports edits after the watermark once and counts them toward the wake limit", () => {
    const old = remark("greptile[bot]", "2026-10-02T11:00:00Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarkIds: [old.id],
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [old]).changes, []);
    const edited = { ...old, editedAt: "2026-10-02T12:06:00Z" };
    const report = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.equal(report.next.remarksThrough, edited.editedAt);
    assert.deepEqual(report.next.remarkIds, [old.id]);
    assert.isTrue(report.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited]).changes, []);
    const late = { ...edited, id: "late" };
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited, late]).changes, [
      { kind: "remarks", remarks: [late] },
    ]);
  });

  it("does not treat a failed check read as a rerun", () => {
    const failed = detail({ checks: [check("lint", "failure")] });
    const reported = evaluatePullRequestWatch(watch(), failed, noRemarks);
    assert.equal(reported.changes.length, 1);
    const unreadable = evaluatePullRequestWatch(reported.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(unreadable.next, failed, noRemarks).changes, []);
  });

  it("reports remarks from others once and never the agent's own", () => {
    const comments = [
      remark("agent-user", "2026-10-02T12:05:00Z", "Fixed in the latest push."),
      remark("macroscope-app[bot]", "2026-10-02T12:06:00Z"),
      remark("reviewer", "2026-10-02T11:00:00Z", "Older than the watch."),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.equal(report.next.remarksThrough, "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("records Codex progress without waking the agent and reports findings and the edited result", () => {
    const codexSummary = (
      status: "running" | "completed",
      findings: boolean | null,
      heading: string,
    ): PullRequestComment => {
      const state = JSON.stringify({
        code_review: {
          commit_sha: "aaaaaaaaaa",
          has_any_findings: findings,
          has_unresolved_findings: findings,
          status,
        },
        security_review: {
          commit_sha: null,
          has_any_findings: null,
          has_unresolved_findings: null,
          status: null,
        },
      });
      return {
        ...remark(
          "chatgpt-codex-connector[bot]",
          "2026-10-02T12:05:00Z",
          `<!-- codex-pull-request-review-summary -->
<!-- codex-review-state:v1 ${state} -->

<details>
<summary><strong>Codex Review Summary</strong>: ${heading}</summary>`,
        ),
        kind: "issue-comment",
        path: null,
      };
    };
    const first = evaluatePullRequestWatch(watch(), detail(), [
      codexSummary("running", null, "🔄 Running"),
    ]);
    assert.deepEqual(first.changes, []);
    assert.equal(first.next.wakes, 0);

    const finding = codexSummary("running", true, "🔄 Running");
    assert.deepEqual(evaluatePullRequestWatch(watch(), detail(), [finding]).changes, [
      { kind: "remarks", remarks: [finding] },
    ]);

    const completed = {
      ...codexSummary("completed", false, "✅ Completed"),
      editedAt: "2026-10-02T12:06:00Z",
    };
    const result = evaluatePullRequestWatch(first.next, detail(), [completed]);
    assert.deepEqual(result.changes, [{ kind: "remarks", remarks: [completed] }]);
    assert.deepEqual(evaluatePullRequestWatch(result.next, detail(), [completed]).changes, []);
  });

  it("reports a CodeRabbit limit notice only when its failed checks are news", () => {
    const limit =
      "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> ## Review limit reached\n";
    const docs = "Failed checks (1 warning)\n| Docstring Coverage |";
    const title = "Failed checks (1 warning)\n| Title check |";
    let watching = watch();
    const wakes = [
      docs,
      limit + docs,
      limit + title,
      limit + title,
      "All passed",
      limit + title,
    ].map((body, minute) => {
      const report = evaluatePullRequestWatch(watching, detail(), [
        {
          ...remark("coderabbitai[bot]", "2026-10-02T12:05:00Z", body),
          id: "summary",
          kind: "issue-comment",
          editedAt: `2026-10-02T12:1${minute}:00Z`,
        },
      ]);
      watching = report.next;
      return report.changes.length;
    });
    assert.deepEqual(wakes, [1, 0, 1, 0, 1, 1]);
  });

  it("keeps other replies and outcomes actionable beside CodeRabbit progress and limit notices", () => {
    const limitMarker = "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->";
    const limitNotice = `${limitMarker}\n\n> [!WARNING]\n> ## Review limit reached\n> \n> Wait.`;
    const bodies = [
      codeRabbitReply("Full review triggered.", "Actions performed"),
      limitNotice,
      `${limitNotice.padEnd(2_500)}\n<summary>❌ Failed checks (1 warning)</summary>`,
      `${limitMarker}\n\n> [!IMPORTANT]\n> ## Review skipped\n> \n> Too many files!`,
      codeRabbitReply("Unable to review.", "Action not completed"),
      codeRabbitReply("Here is the answer to your question."),
      "Review triggered.",
      codeRabbitReply("Review triggered.").replace(
        "<!-- This is an auto-generated reply by CodeRabbit -->",
        "",
      ),
    ];
    const comments = [
      ...bodies.map((body, index) => ({
        ...remark("coderabbitai[bot]", "2026-10-02T12:06:00Z", body),
        id: `coderabbit-${index}`,
      })),
      remark("other-bot[bot]", "2026-10-02T12:06:00Z", bodies[0]),
      remark("reviewer", "2026-10-02T12:06:00Z", bodies[0]),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: comments.slice(2) }]);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it.each([
    ["an approval", { kind: "review", reviewState: "APPROVED", body: "" }, false],
    ["a change request", { kind: "review", reviewState: "CHANGES_REQUESTED", body: "" }, true],
    [
      "a clean review",
      { body: "<!-- id -->\n### Review complete · No findings\n\nPasses." },
      false,
    ],
    ["a clean review in prose", { body: "Didn't find any major issues. Nice work!" }, false],
    ["a review with findings", { body: "### Review complete · 2 findings\n\nNo bugs." }, true],
    ["a half-clean review", { body: "No security issues. 1 correctness issue below." }, true],
    ["a request naming errors", { body: "Please fix this.\n\nMake sure no errors leak." }, true],
    ["missing tests", { body: "There are no tests for error handling." }, true],
    ["an inline comment", { kind: "review-comment", body: "No issues here." }, true],
    [
      "a clean review whose later section is not",
      { body: `### Security: no issues found\n\n${LONG}\n\n### Correctness: 2 blocking issues` },
      true,
    ],
    [
      "a clean review with a failed section",
      { body: `No issues found.\n\n${LONG}\n\n## Tests failed\n\nSee the log.` },
      true,
    ],
    [
      "a clean review of a change to error handling",
      { body: `No issues found.\n\n${LONG}\n\nFailed uploads retry; adds a regression test.` },
      false,
    ],
    [
      "a clean review listing kinds",
      { body: "Reviewed: no bugs, regressions or warnings." },
      false,
    ],
    [
      "an approval with an issue",
      { ...APPROVED, body: "Approved, but 1 minor issue: missing null check in foo.ts" },
      true,
    ],
    ["an approval with a request", { ...APPROVED, body: "LGTM. Please add a test." }, true],
    ["an approval with a note", { ...APPROVED, body: `Approved.\n\n${LONG}` }, false],
    ["a workflow comment", { login: "github-actions", body: "Preview is ready." }, false],
    ["a size report", { login: "github-actions", body: "Size increased by 180 B." }, false],
    ["a failing workflow comment", { login: "github-actions", body: "Deploy failed." }, true],
    [
      "a workflow comment that fails further down",
      { login: "github-actions", body: `## Verification report\n\n${LONG}\n\nSmoke test failed.` },
      true,
    ],
    ["a workflow warning", { login: "github-actions", body: "⚠️ Possible conflict" }, true],
    ["a workflow regression", { login: "github-actions", body: "1 benchmark regressed" }, true],
    [
      "a workflow limit",
      { login: "github-actions", body: "This exceeds the size threshold." },
      true,
    ],
    [
      "a workflow comment counting zero",
      { login: "github-actions", body: "142 passed, 0 failed, 0 type errors. No lint warnings." },
      false,
    ],
    [
      "a workflow table of zeros",
      {
        login: "github-actions",
        body: "| Suite | Passed | Failed | Warnings |\n| --- | ---: | ---: | ---: |\n| Unit | 50 | 0 | 0 |",
      },
      false,
    ],
    [
      "a workflow table with a failure",
      {
        login: "github-actions",
        body: "| Suite | Passed | Failed |\n| --- | ---: | ---: |\n| Unit | 50 | 0 |\n| Browser | 9 | 3 |",
      },
      true,
    ],
    [
      "a workflow table with no new failures",
      {
        login: "github-actions",
        body: "| Result | main | This PR | Difference |\n| :-: | :-: | :-: | :-: |\n| Failed | 24 | 24 | 0 |",
      },
      false,
    ],
    [
      "a workflow table with a new failure",
      {
        login: "github-actions",
        body: "| Result | main | This PR | Difference |\n| :-: | :-: | :-: | :-: |\n| Failed | 24 | 25 | +1 |",
      },
      true,
    ],
    [
      "a workflow table with a failed status",
      { login: "github-actions", body: "| Job | Result |\n| --- | --- |\n| Browser | failure |" },
      true,
    ],
    [
      "a workflow comment naming a suite",
      { login: "github-actions", body: "Tests started: `regression`, `error-pages`" },
      false,
    ],
    [
      "a workflow comment about a fixed problem",
      { login: "github-actions", body: "The earlier warning is resolved." },
      false,
    ],
    [
      "a clean review with a count of zero",
      { body: `No issues found.\n\n${LONG}\n\n0 type errors, 3 comments resolved.` },
      false,
    ],
    [
      "a clean review with a bold failed section",
      { body: `No issues found.\n\n${LONG}\n\n**Smoke tests failed**\n\nSee the log.` },
      true,
    ],
    [
      "a clean review with a collapsed failed section",
      {
        body: `No issues found.\n\n${LONG}\n\n<details>\n<summary><b>Smoke tests</b> failed</summary>\n\nSee the log.\n\n</details>`,
      },
      true,
    ],
    [
      "a clean review that asks for a change",
      { body: `No issues found.\n\n${LONG} The stale entry should be removed before merging.` },
      true,
    ],
    [
      "an approval that suggests a change",
      { ...APPROVED, body: "Approved with one caveat: consider adding a null guard." },
      true,
    ],
    [
      "an approval that asks for a test",
      { ...APPROVED, body: "LGTM, though you should add a rollback test." },
      true,
    ],
    [
      "an approval with a nit",
      { ...APPROVED, body: "Approved.\n\nNit: the name is misleading." },
      true,
    ],
    [
      "an approval asking for a reaction",
      {
        ...APPROVED,
        body: "Approved. Please react with 👍 or 👎, or tag the bot to review again.",
      },
      false,
    ],
    [
      "an approval with nothing to do",
      { ...APPROVED, body: "Approved. No nits, and nothing to fix before merging." },
      false,
    ],
    [
      "a long coverage report",
      { login: "github-actions", body: `## Coverage report\n\n${LONG.repeat(250)}` },
      false,
    ],
    [
      "a workflow comment titled for a check",
      { login: "github-actions", body: "## Regression check\n\nEvery run is within the limit." },
      false,
    ],
    [
      "a workflow comment titled for a failure",
      { login: "github-actions", body: "## Backend test failures\n\nSee the run." },
      true,
    ],
    [
      "a workflow table naming an error file",
      { login: "github-actions", body: "| File | Lines |\n| --- | --- |\n| src/errors.ts | 90% |" },
      false,
    ],
    ["a workflow count of several", { login: "github-actions", body: "Found 3 error(s)" }, true],
    [
      "a clean review naming a status code",
      { body: `No issues found.\n\n${LONG}\n\nIt explains the 404 failure and the retry.` },
      false,
    ],
    [
      "a comment too long to scan",
      { login: "github-actions", body: `Report\n${LONG.repeat(900)}` },
      true,
    ],
    ["another bot's comment", { body: "Preview is ready." }, true],
    ["a person's approval", { kind: "review", reviewState: "APPROVED", isBot: false }, true],
    ["a person's clean review", { body: "No issues, looks good.", isBot: false }, true],
  ] as const)("wakes for %s from a bot only when it can be acted on", (_, input, wakes) => {
    const {
      login = "review-bot",
      isBot = true,
      ...overrides
    } = {
      login: undefined,
      isBot: undefined,
      ...input,
    };
    const comment: PullRequestComment = {
      ...remark(login, "2026-10-02T12:05:00Z"),
      kind: "issue-comment",
      path: null,
      ...overrides,
      author: { login, name: null, avatarUrl: null, isBot },
    };
    const report = evaluatePullRequestWatch(watch(), detail(), [comment]);
    assert.deepEqual(report.changes, wakes ? [{ kind: "remarks", remarks: [comment] }] : []);
    // Read either way, so it never comes back as news.
    assert.equal(report.next.remarksThrough, comment.createdAt);
    assert.equal(report.next.untold?.total, wakes ? undefined : 1);
  });

  it("tells quiet bot news once, in the next wake, with an edited comment counted once", () => {
    const summary = (minute: string, body: string): PullRequestComment => ({
      ...remark("review-bot[bot]", "2026-10-02T12:01:00Z", body),
      id: "summary",
      kind: "issue-comment",
      path: null,
      editedAt: `2026-10-02T12:${minute}:00Z`,
    });
    const approval = {
      ...review("review-bot[bot]", "2026-10-02T12:04:00Z", "APPROVED"),
      url: "https://github.com/o/r/pull/1#approval",
    };
    const first = evaluatePullRequestWatch(watch(), detail(), [
      summary("02", "No findings on the first commit."),
    ]);
    const second = evaluatePullRequestWatch(first.next, detail(), [
      summary("03", "No findings on the second commit."),
      approval,
    ]);
    assert.deepEqual([first.changes, second.changes, second.next.wakes], [[], [], 0]);
    assert.equal(second.next.untold?.total, 2);

    const failed = detail({ checks: [check("lint", "failure")] });
    const third = evaluatePullRequestWatch(second.next, failed, noRemarks);
    const text = wakeText(third, {});
    assert.include(text, "- Since the last update, without waking you:");
    assert.include(text, "No findings on the second commit.");
    assert.include(text, "  - review-bot[bot]: APPROVED https://github.com/o/r/pull/1#approval");
    assert.notInclude(text, "first commit");
    assert.isUndefined(third.next.untold);
  });

  it("wakes for a bot's approval when the agent stays to merge and it was the one needed", () => {
    const approval: PullRequestComment = review(
      "review-bot[bot]",
      "2026-10-02T12:04:00Z",
      "APPROVED",
    );
    const changes = (
      until: "merged" | undefined,
      reviewDecision: Detail["reviewDecision"],
      earlier: ReadonlyArray<PullRequestComment> = [],
    ) =>
      evaluatePullRequestWatch(watch(until && { until }), detail({ reviewDecision }), [
        ...earlier,
        approval,
      ]).changes.length;
    assert.deepEqual([changes(undefined, "approved"), changes("merged", "approved")], [0, 1]);
    assert.equal(changes("merged", "review-required"), 0);
    // A branch without a review rule has no decision, so the approval is all there is to wait for.
    assert.deepEqual([changes(undefined, null), changes("merged", null)], [0, 1]);
    const blocked = review("person", "2026-10-01T12:00:00Z", "CHANGES_REQUESTED");
    assert.equal(changes("merged", null, [blocked]), 0);
  });

  // regression: an approval 90 seconds before watch_pull_request counted as old, and the
  // checks-passed wake said nothing about it, so the agent kept saying it waited on review
  it("reports an approval from just before the watch began, but not older comments", () => {
    const lookedBack = DateTime.formatIso(
      DateTime.makeUnsafe(Date.parse(STARTED) - PULL_REQUEST_WATCH_VERDICT_LOOKBACK_MS),
    );
    const approval = review("maintainer", "2026-10-02T11:58:32Z", "APPROVED");
    const remarks = [
      review("alice", "2026-10-02T11:30:00Z", "APPROVED"),
      remark("bot", "2026-10-02T11:59:00Z", "Summary of changes."),
      review("bot", "2026-10-02T11:59:10Z", "COMMENTED"),
      approval,
    ];
    const green = detail({ checks: [{ ...check("required-check", "success"), required: true }] });
    const first = evaluatePullRequestWatch(watch({ remarksThrough: lookedBack }), green, remarks);
    assert.deepEqual(first.changes, [
      { kind: "checks-passed", count: 1, required: true },
      { kind: "remarks", remarks: [approval] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(first.next, green, remarks).changes, []);
    // A watch saved before the lookback started its cursor at its own start.
    assert.deepEqual(evaluatePullRequestWatch(watch(), green, remarks).changes, [
      { kind: "checks-passed", count: 1, required: true },
    ]);

    const text = wakeText(first, {
      reviewDecision: "approved",
      reviewers: pullRequestReviewers(remarks),
    });
    assert.include(text, "- All 1 required check passed on d2bcd96.");
    assert.include(text, "  - maintainer: APPROVED");
    assert.include(text, "- Review: approved by alice, maintainer.");
    assert.include(text, "- Merge: no conflicts with main.");
  });

  it("counts each reviewer's latest verdict, so a dismissal or later change request wins", () => {
    const reviewers = pullRequestReviewers([
      review("carol", "2026-10-02T12:03:00Z", "COMMENTED"),
      review("bob", "2026-10-02T12:04:00Z", "changes_requested"),
      review("alice", "2026-10-02T12:01:00Z", "APPROVED"),
      review("bob", "2026-10-02T12:02:00Z", "APPROVED"),
      review("carol", "2026-10-02T12:00:00Z", "APPROVED"),
      review("dave", "2026-10-02T12:00:00Z", "APPROVED"),
      review("dave", "2026-10-02T12:05:00Z", "DISMISSED"),
      remark("erin", "2026-10-02T12:06:00Z", "LGTM"),
    ]);
    assert.deepEqual(reviewers, {
      approved: ["carol", "alice"],
      changesRequested: ["bob"],
      changeRequests: [
        { id: "bob-changes_requested-2026-10-02T12:04:00Z", at: "2026-10-02T12:04:00Z" },
      ],
    });
  });

  it("says where the review and merge stand on every wake", () => {
    const passed = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("t", "success")] }),
      noRemarks,
    );
    const lines = (overrides: Partial<PullRequestStanding>) =>
      wakeText(passed, overrides)
        .split("\n")
        .filter((line) => line.startsWith("- Review:") || line.startsWith("- Merge:"));
    assert.deepEqual(lines({}), [
      "- Review: review required, not approved yet.",
      "- Merge: no conflicts with main.",
    ]);
    assert.deepEqual(
      lines({
        reviewers: { approved: ["alice"], changesRequested: [] },
        mergeability: "conflicting",
        isDraft: true,
      }),
      [
        "- Review: review required, approved so far by alice.",
        "- Merge: draft, conflicts with main.",
      ],
    );
    assert.deepEqual(
      lines({
        reviewDecision: "changes-requested",
        reviewers: { approved: [], changesRequested: ["bob"] },
        mergeability: "unknown",
        autoMergeEnabled: true,
      }),
      [
        "- Review: changes requested by bob.",
        "- Merge: conflict check against main still running, auto-merge on.",
      ],
    );
    // Without a review rule the host reports no decision; the reviews are the state.
    assert.deepEqual(
      lines({ reviewDecision: null, reviewers: { approved: ["alice"], changesRequested: [] } }),
      ["- Review: approved by alice.", "- Merge: no conflicts with main."],
    );
    assert.deepEqual(lines({ reviewDecision: null, reviewers: null }).slice(0, 1), [
      "- Review: not known yet.",
    ]);
  });

  it.each([
    [
      "a bot's leading badge",
      '<a href="https://app.coderabbit.ai/change-stack/o/r/pull/1?cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://coderabbit.ai/badge-dark.svg"><img alt="Severity > `Minor`" src="https://coderabbit.ai/badge.svg"></picture></a>\r\n\r\n_⚠️ Potential issue_ | _🟠 Major_\r\n\r\n**Guard the empty list.**',
      "_⚠️ Potential issue_ | _🟠 Major_ **Guard the empty list.**",
    ],
  ])("quotes a remark's text without its HTML tags: %s", (_name, body, quoted) => {
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      headSha: null,
      report,
      standing: standing(),
    });
    assert.include(text, `: "${quoted}" `);
  });

  it("reports a conflict once, until the branch is clean again", () => {
    const conflicting = detail({ mergeability: "conflicting" });
    const first = evaluatePullRequestWatch(watch(), conflicting, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "conflicting" }]);
    const { headSha: _unreadHead, ...headUnread } = conflicting;
    const unread = evaluatePullRequestWatch(first.next, headUnread, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(unread.next, conflicting, noRemarks).changes, []);
    const recomputing = evaluatePullRequestWatch(
      first.next,
      detail({ mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(recomputing.next, conflicting, noRemarks).changes,
      [],
    );
    const clean = evaluatePullRequestWatch(first.next, detail(), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, conflicting, noRemarks).changes, [
      { kind: "conflicting" },
    ]);
    const pushed = { headSha: "bbbbbbbbbb" };
    const recomputed = evaluatePullRequestWatch(
      first.next,
      detail({ ...pushed, mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        recomputed.next,
        detail({ ...pushed, mergeability: "conflicting" }),
        noRemarks,
      ).changes,
      [{ kind: "conflicting" }],
    );
  });

  it("reports each merge queue removal once while the head checks stay green", () => {
    const green = detail({ checks: [check("test", "success")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    const removed = (id: string, removedAt: string) =>
      detail({ ...green, mergeQueueRemoval: { id, removedAt, reason: "Merge conflict" } });

    const dropped = removed("first", "2026-10-02T12:10:00Z");
    const first = evaluatePullRequestWatch(watching, dropped, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
    const wake = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      headSha: first.next.headSha,
      report: first,
      standing: standing(),
    });
    assert.deepEqual(wake.notification, {
      source: { kind: "monitor" },
      outcome: "failed",
      summary: "#1: removed from merge queue",
    });
    assert.deepEqual(evaluatePullRequestWatch(first.next, dropped, noRemarks).changes, []);
    // A read without queue news keeps the removal already told.
    const quiet = evaluatePullRequestWatch(first.next, green, noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(quiet.next, dropped, noRemarks).changes, []);

    const again = removed("second", "2026-10-02T12:20:00Z");
    assert.equal(evaluatePullRequestWatch(first.next, again, noRemarks).changes.length, 1);
    const before = removed("before", "2026-10-02T11:00:00Z");
    const baseline = evaluatePullRequestWatch(
      watch({ headSha: watching.headSha, passed: true, passedChecks: watching.passedChecks }),
      before,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    for (const prior of [watching, baseline.next]) {
      const skewed = evaluatePullRequestWatch(
        prior,
        removed("new", "2026-10-02T11:59:58Z"),
        noRemarks,
      );
      assert.deepEqual(skewed.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
      assert.deepEqual(
        evaluatePullRequestWatch(skewed.next, removed("new", "2026-10-02T11:59:58Z"), noRemarks)
          .changes,
        [],
      );
    }
  });

  it("stays quiet when the queue lets go of a pull request by merging it", () => {
    const watching = evaluatePullRequestWatch(watch(), detail(), noRemarks).next;
    const merging = detail({
      mergeQueueRemoval: { id: "landed", removedAt: "2026-10-02T12:10:00Z", reason: "merged" },
    });
    const read = evaluatePullRequestWatch(watching, merging, noRemarks);
    assert.deepEqual(read.changes, []);
    assert.equal(read.next.mergeQueueRemovalId, "landed");
  });

  it("stops after the wake limit unless the head moves", () => {
    const comments = [remark("reviewer", "2026-10-02T12:10:00Z")];
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    assert.isTrue(evaluatePullRequestWatch(tired, detail(), comments).exhausted);
    const pushed = evaluatePullRequestWatch(tired, detail({ headSha: "cccccccccc" }), comments);
    assert.isFalse(pushed.exhausted);
    assert.equal(pushed.next.wakes, 1);
  });

  const anHourLater = (
    first: ThreadPullRequestWatch,
    read: Detail,
  ): ReadonlyArray<ReadonlyArray<string>> => {
    const kinds: Array<ReadonlyArray<string>> = [];
    let current = first;
    for (let minute = 0; minute <= 60; minute += 10) {
      const { changes, next } = evaluate(current, read, noRemarks, minute * 60_000);
      kinds.push(changes.map((change) => change.kind));
      current = next;
    }
    return kinds;
  };

  it("starts the no-checks clock while a fresh watch awaits its baseline", () => {
    assert.deepEqual(
      anHourLater(watch({ awaitingBaseline: "all" }), detail({ checks: [] })).flat(),
      ["no-checks"],
    );
  });
});

describe("pullRequestWatchEndMessage", () => {
  const url = "https://git.cafe/pingdotgg/t3code/pull/7";
  const AFTER_MERGE =
    "Do anything you planned for after the merge, such as checking the deploy, then end your turn.";
  const end = (overrides: Partial<Parameters<typeof pullRequestWatchEndMessage>[0]["detail"]>) =>
    pullRequestWatchEndMessage({
      number: 7,
      url,
      detail: { state: "merged", baseBranch: "main", ...overrides },
    });
  const mergeCommitSha = "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9";

  it("says how the pull request ended, with the merge commit and merger the host reports", () => {
    const merged = end({
      mergeCommitSha,
      mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
    });
    assert.equal(
      merged.text,
      `Pull request #7 (${url}) was merged into main by juliusmarminge as 3b2f958, so T3 Code stopped watching it. ${AFTER_MERGE}`,
    );
    assert.deepEqual(merged.notification, {
      source: { kind: "monitor" },
      outcome: "completed",
      summary: "#7: merged, stopped watching",
    });
    // GitCafe reports a merge made on GitHub without who made it.
    assert.equal(
      end({ mergeCommitSha }).text,
      `Pull request #7 (${url}) was merged into main as 3b2f958, so T3 Code stopped watching it. ${AFTER_MERGE}`,
    );

    const closed = end({ state: "closed" });
    assert.equal(
      closed.text,
      `Pull request #7 (${url}) was closed without merging, so T3 Code stopped watching it. If it is reopened, call watch_pull_request to watch it again.`,
    );
    assert.equal(closed.notification.summary, "#7: closed, stopped watching");
  });
});

describe("pullRequestWatchMessage", () => {
  it("is never offered back as a Tab suggestion", () => {
    const { text } = pullRequestWatchMessage({
      number: 42,
      url: "https://github.com/acme/app/pull/42",
      headSha: "0123456789abcdef",
      standing: standing(),
      report: {
        changes: [{ kind: "checks-passed", count: 8, required: true }],
        gate: { checks: [], required: true, passed: true },
        next: watch(),
        exhausted: false,
      },
    });
    const turn = {
      message: {
        messageId: MessageId.make("message:watch"),
        text: "watch this pr",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
      inlineContextLength: 0,
      appThread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("t"),
        },
      },
    } as const;
    assert.isNull(offerablePromptSuggestion(turn, text));
    assert.equal(
      offerablePromptSuggestion(turn, "Update the PR description too"),
      "Update the PR description too",
    );
  });
});
