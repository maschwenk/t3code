import type { CeoPendingQuestion } from "@t3tools/contracts/ceoMode";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  type CeoActionPlan,
  type CeoCardContext,
  ceoStepCommand,
  planCeoAction,
} from "./ceoActions.ts";
import type { CeoRunSummary } from "./CeoThreadSource.ts";

const THREAD = ThreadId.make("thread:a");
const RUN = RunId.make("run:a");
const TOMORROW_8AM = "2026-12-11T13:00:00.000Z";
const started = DateTime.makeUnsafe("2026-12-10T14:00:00.000Z");

const card = (overrides: Partial<CeoCardContext> = {}): CeoCardContext => ({
  threadId: THREAD,
  runId: RUN,
  question: null,
  questionUnread: false,
  options: [
    {
      label: "Merge it",
      messageToThread: "merge the PR",
      after: "keep",
      snoozeUntil: null,
      outsideEffect: null,
    },
    {
      label: "Merge, check tomorrow",
      messageToThread: "merge it",
      after: "snooze",
      snoozeUntil: "2026-12-11T15:00:00.000Z",
      outsideEffect: null,
    },
    {
      label: "Done here",
      messageToThread: null,
      after: "settle",
      snoozeUntil: null,
      outsideEffect: null,
    },
    {
      label: "Not now",
      messageToThread: null,
      after: "keep",
      snoozeUntil: null,
      outsideEffect: null,
    },
  ],
  settled: false,
  ...overrides,
});

const question: CeoPendingQuestion = {
  requestId: RuntimeRequestId.make("request:a"),
  kind: "question",
  text: "Which database should the migration run on?",
  questionId: "q1",
  choices: [{ label: "Staging" }, { label: "Production" }],
  acceptsTypedAnswer: true,
  answeredBy: "card",
};

/** A question with several parts: only the thread's own form can answer it. */
const severalParts: CeoPendingQuestion = {
  ...question,
  questionId: null,
  choices: [],
  acceptsTypedAnswer: false,
  answeredBy: "thread",
};

const approval: CeoPendingQuestion = {
  requestId: RuntimeRequestId.make("request:approval"),
  kind: "approval",
  text: "Run the migration on production?",
  questionId: null,
  choices: [],
  acceptsTypedAnswer: false,
  answeredBy: "thread",
};

const pendingQuestion = {
  pending: true,
  questions: [
    {
      id: "q1",
      header: "Database",
      question: "Which database should the migration run on?",
      options: [
        { label: "Staging", description: "The shared staging database" },
        { label: "Production", description: "The live database" },
      ],
    },
  ],
};

const ended: ReadonlyArray<CeoRunSummary> = [
  { id: RUN, ordinal: 1, status: "completed", startedAt: started },
];
const stillRunning: ReadonlyArray<CeoRunSummary> = [
  { id: RUN, ordinal: 1, status: "running", startedAt: started },
];
/** The run that asked the question, waiting for the answer. */
const waitingOnUser: ReadonlyArray<CeoRunSummary> = [
  { id: RUN, ordinal: 1, status: "waiting", startedAt: started },
];
const newerRunStarted: ReadonlyArray<CeoRunSummary> = [
  ...ended,
  { id: RunId.make("run:a2"), ordinal: 2, status: "running", startedAt: started },
];

function committed(plan: CeoActionPlan) {
  if (plan.kind !== "commit") throw new Error(`expected a commit, got ${plan.kind}`);
  return plan;
}

function command(
  plan: CeoActionPlan,
  index: number,
  view: Parameters<typeof ceoStepCommand>[1]["view"],
): OrchestrationV2Command | null {
  const step = committed(plan).steps[index];
  if (step === undefined) throw new Error(`no step ${index}`);
  return ceoStepCommand(step, {
    threadId: THREAD,
    key: "action-1:0",
    view,
    snoozeUntil: TOMORROW_8AM,
  });
}

describe("card actions", () => {
  it("sends a picked option's message as the user's next message once the run it answers ended", () => {
    const plan = planCeoAction({ kind: "option", index: 0 }, card());
    const sent = command(plan, 0, { runs: ended });
    assert.strictEqual(sent?.type, "message.dispatch");
    if (sent?.type !== "message.dispatch") return;
    assert.strictEqual(sent.text, "merge the PR");
    assert.deepStrictEqual(sent.dispatchMode, { type: "start_immediately" });
    assert.strictEqual(committed(plan).summary, "Merge it");
    assert.deepStrictEqual(committed(plan).outcome, {
      kind: "pill",
      pillIndex: 0,
      text: "merge the PR",
      editRatio: 0,
    });
  });

  it("never steers: sends nothing while the run still goes or once a newer run started", () => {
    for (const action of [
      { kind: "option", index: 0 } as const,
      { kind: "reply", text: "also bump the version" } as const,
      { kind: "settle" } as const,
    ]) {
      const plan = planCeoAction(action, card());
      assert.isNull(command(plan, 0, { runs: stillRunning }), action.kind);
      assert.isNull(command(plan, 0, { runs: newerRunStarted }), action.kind);
    }
  });

  it("settles after the run the card is about, and only confirms a thread that is already settled", () => {
    const settle = command(planCeoAction({ kind: "settle" }, card()), 0, { runs: ended });
    if (settle?.type !== "thread.settle") throw new Error(`expected a settle, got ${settle?.type}`);
    assert.deepStrictEqual(settle, {
      type: "thread.settle",
      commandId: settle.commandId,
      threadId: THREAD,
      expectedLatestRunId: RUN,
    });

    const confirm = committed(planCeoAction({ kind: "settle" }, card({ settled: true })));
    assert.deepStrictEqual(confirm.steps, []);
    assert.isTrue(confirm.confirmsSettle);
  });

  it("snoozes after an option's message with its own command, since the message starts a new run", () => {
    const plan = planCeoAction({ kind: "option", index: 1 }, card());
    assert.deepStrictEqual(
      committed(plan).steps.map((step) => step.kind),
      ["quickReply", "snoozeAfterSend"],
    );
    const snooze = command(plan, 1, {});
    assert.strictEqual(snooze?.type, "thread.snooze");
    if (snooze?.type === "thread.snooze") assert.strictEqual(snooze.snoozedUntil, TOMORROW_8AM);
  });

  it("sends a spoken reply and then snoozes it, so one request can do both", () => {
    const monday = "2026-12-14T13:00:00.000Z";
    const plan = planCeoAction(
      { kind: "reply", text: "add a regression test", snoozeAfter: { until: monday } },
      card(),
    );
    assert.strictEqual(committed(plan).summary, "Sent: add a regression test, then snooze");
    assert.strictEqual(command(plan, 0, { runs: ended })?.type, "message.dispatch");
    assert.deepStrictEqual(committed(plan).steps[1], {
      kind: "snoozeAfterSend",
      snoozeUntil: monday,
    });
    assert.strictEqual(command(plan, 1, {})?.type, "thread.snooze");
  });

  it("lets a snooze asked for with a pick override the option's time, but never turn a settle into a snooze", () => {
    const keep = committed(planCeoAction({ kind: "option", index: 0, snoozeAfter: {} }, card()));
    assert.deepStrictEqual(keep.steps[1], { kind: "snoozeAfterSend", snoozeUntil: null });
    assert.strictEqual(keep.summary, "Merge it, then snooze");

    // The option snoozes to 3 PM by itself; "snooze it till tomorrow" means 8 AM tomorrow instead.
    const ownTime = committed(planCeoAction({ kind: "option", index: 1, snoozeAfter: {} }, card()));
    assert.deepStrictEqual(ownTime.steps[1], { kind: "snoozeAfterSend", snoozeUntil: null });
    assert.strictEqual(ownTime.summary, "Merge, check tomorrow");

    const settles = committed(planCeoAction({ kind: "option", index: 2, snoozeAfter: {} }, card()));
    assert.isTrue(settles.confirmsSettle);
    assert.strictEqual(command(settles, 0, { runs: ended })?.type, "thread.settle");

    // No message to send: the pick becomes the snooze itself.
    const later = committed(planCeoAction({ kind: "option", index: 3, snoozeAfter: {} }, card()));
    assert.isFalse(later.backOfLine);
    assert.strictEqual(command(later, 0, { runs: ended })?.type, "thread.snooze");
  });

  it("settles from an option without a message, and moves a keep-only option to the back of the line", () => {
    const settle = committed(planCeoAction({ kind: "option", index: 2 }, card()));
    assert.isTrue(settle.confirmsSettle);
    assert.strictEqual(command(settle, 0, { runs: ended })?.type, "thread.settle");

    const later = committed(planCeoAction({ kind: "option", index: 3 }, card()));
    assert.deepStrictEqual(later.steps, []);
    assert.isTrue(later.backOfLine);
  });

  it("snoozes until 8 AM tomorrow when no time is given", () => {
    const plan = planCeoAction({ kind: "snooze" }, card());
    assert.strictEqual(committed(plan).summary, "Snoozed until 8 AM");
    const snooze = command(plan, 0, { runs: ended });
    assert.strictEqual(snooze?.type, "thread.snooze");
    if (snooze?.type === "thread.snooze") assert.strictEqual(snooze.snoozedUntil, TOMORROW_8AM);
  });

  it("answers an open question with a typed reply or a choice, and sends nothing once it was answered", () => {
    const typed = planCeoAction(
      { kind: "reply", text: "Staging, then production" },
      card({ question }),
    );
    const respond = command(typed, 0, { question: pendingQuestion });
    if (respond?.type !== "runtime-request.respond") {
      throw new Error(`expected an answer, got ${respond?.type}`);
    }
    assert.deepStrictEqual(respond, {
      type: "runtime-request.respond",
      commandId: respond.commandId,
      threadId: THREAD,
      requestId: question.requestId,
      answers: { q1: "Staging, then production" },
    });

    const choice = planCeoAction({ kind: "choice", index: 1 }, card({ question }));
    const answered = command(choice, 0, { question: pendingQuestion });
    assert.strictEqual(answered?.type, "runtime-request.respond");
    if (answered?.type === "runtime-request.respond") {
      assert.deepStrictEqual(answered.answers, { q1: "Production" });
    }
    assert.deepStrictEqual(committed(choice).outcome, {
      kind: "pill",
      pillIndex: 1,
      text: "Production",
      editRatio: 0,
    });

    assert.isNull(command(choice, 0, { question: { ...pendingQuestion, pending: false } }));
  });

  it("snoozes a thread while it waits on its question, and not once it was answered or a newer run started", () => {
    for (const asked of [question, severalParts]) {
      const plan = planCeoAction({ kind: "snooze" }, card({ question: asked }));
      const snooze = command(plan, 0, { runs: waitingOnUser, question: pendingQuestion });
      if (snooze?.type !== "thread.snooze")
        throw new Error(`expected a snooze, got ${snooze?.type}`);
      assert.strictEqual(snooze.snoozedUntil, TOMORROW_8AM);
      const answered = { ...pendingQuestion, pending: false };
      assert.isNull(command(plan, 0, { runs: waitingOnUser, question: answered }));
      assert.isNull(command(plan, 0, { runs: newerRunStarted, question: pendingQuestion }));
    }
  });

  it("turns down at once what a waiting thread can't take, instead of failing after the undo window", () => {
    const actions = [
      { kind: "settle" },
      { kind: "snooze" },
      { kind: "reply", text: "yes, go ahead" },
      { kind: "option", index: 0 },
      { kind: "choice", index: 0 },
    ] as const;
    for (const action of actions) {
      // An approval is answered in the thread, and one CEO mode has not read could be one.
      assert.strictEqual(planCeoAction(action, card({ question: approval })).kind, "refused");
      assert.strictEqual(planCeoAction(action, card({ questionUnread: true })).kind, "refused");
    }
    // Settling a thread whose run waits for an answer would leave the question hanging.
    assert.strictEqual(planCeoAction({ kind: "settle" }, card({ question })).kind, "refused");
    assert.strictEqual(
      planCeoAction({ kind: "option", index: 2 }, card({ question })).kind,
      "refused",
    );
    const choicesOnly = card({ question: { ...question, acceptsTypedAnswer: false } });
    assert.strictEqual(
      planCeoAction({ kind: "reply", text: "Staging" }, choicesOnly).kind,
      "refused",
    );
    const inThread = card({ question: severalParts });
    assert.strictEqual(planCeoAction({ kind: "reply", text: "Staging" }, inThread).kind, "refused");
    assert.strictEqual(planCeoAction({ kind: "option", index: 0 }, inThread).kind, "refused");
  });

  it("answers a question that takes the user's next message with a message, and lets it be settled", () => {
    const byMessage = card({ question: { ...severalParts, answeredBy: "message" } });
    const reply = planCeoAction({ kind: "reply", text: "Use staging" }, byMessage);
    assert.strictEqual(committed(reply).summary, "Sent: Use staging");
    const queued = Array.from({ length: 7 }, (_, i) => ({
      id: RunId.make(`queued:${i}`),
      ordinal: 3 + i,
      status: "queued" as const,
      startedAt: null,
    }));
    const view = { runs: [...ended, ...queued], question: pendingQuestion };
    assert.strictEqual(command(reply, 0, view)?.type, "message.dispatch");
    const option = planCeoAction({ kind: "option", index: 0 }, byMessage);
    assert.strictEqual(command(option, 0, view)?.type, "message.dispatch");
    assert.isNull(command(option, 0, { runs: ended }));
    assert.isNull(
      command(option, 0, { ...view, question: { ...pendingQuestion, pending: false } }),
    );
    assert.isNull(command(option, 0, { ...view, runs: [...newerRunStarted, ...queued] }));
    const settle = command(planCeoAction({ kind: "settle" }, byMessage), 0, { runs: ended });
    assert.strictEqual(settle?.type, "thread.settle");
  });

  it("never signs a provider out", () => {
    assert.strictEqual(planCeoAction({ kind: "reply", text: " /LOGOUT " }, card()).kind, "refused");
    const logoutOption = card({
      options: [
        {
          label: "Sign out",
          messageToThread: "/logout",
          after: "keep",
          snoozeUntil: null,
          outsideEffect: null,
        },
      ],
    });
    assert.strictEqual(planCeoAction({ kind: "option", index: 0 }, logoutOption).kind, "refused");
  });

  it("passes skip and open through without touching the thread", () => {
    assert.deepStrictEqual(planCeoAction({ kind: "skip" }, card()), { kind: "skip" });
    assert.deepStrictEqual(planCeoAction({ kind: "open" }, card()), { kind: "open" });
  });
});
