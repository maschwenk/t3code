import {
  type CeoBriefOption,
  type CeoBriefState,
  type CeoCard,
  type CeoLine,
  type CeoLooseEnd,
  type CeoPendingQuestion,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ceoAnswerStartsWork,
  ceoCardAllows,
  ceoCardKey,
  ceoCardPicks,
  ceoLooseEndsFirst,
  type CeoPick,
  ceoSharedOutsideEffect,
  type CeoShown,
  ceoShownCard,
  ceoTallyKey,
  NOTHING_SHOWN,
} from "./ceoCard.logic";

function briefWith(options: ReadonlyArray<CeoBriefOption>, recommended: number): CeoBriefState {
  return {
    status: "ready",
    brief: {
      verdict: "decide",
      confidence: "medium",
      headline: "The migration ran on staging.",
      needs: "Say whether to run it in production.",
      pendingQuestion: null,
      options,
      recommended,
      spokenText: "The migration ran on staging.",
      snoozeUntil: null,
      wakeReason: null,
      looseEnds: [],
      factsDigest: "",
      unverified: [],
      threadId: ThreadId.make("thread-1"),
      briefKey: "key-1",
      fromRunId: RunId.make("run-1"),
      writtenAt: "2026-12-11T15:00:00.000Z",
      writer: { kind: "agent", modelSelection: null, durationMs: 1_000 },
    },
  };
}

const sends: CeoBriefOption = {
  label: "Run it in production",
  messageToThread: "Go ahead.",
  after: "keep",
  snoozeUntil: null,
  outsideEffect: 'Posts in #ops as you: "Running the orders migration now."',
};
const waitsForMonday: CeoBriefOption = {
  label: "Wait for Monday",
  messageToThread: null,
  after: "snooze",
  snoozeUntil: null,
  outsideEffect: null,
};
const callsItDone: CeoBriefOption = {
  label: "Call it done",
  messageToThread: null,
  after: "settle",
  snoozeUntil: null,
  outsideEffect: null,
};
const looksLater: CeoBriefOption = {
  label: "Look at it later",
  messageToThread: null,
  after: "keep",
  snoozeUntil: null,
  outsideEffect: null,
};

const writtenBrief = briefWith([sends, waitsForMonday], 1);

const question: CeoPendingQuestion = {
  requestId: RuntimeRequestId.make("request-1"),
  kind: "question",
  text: "Run it in production now?",
  questionId: "run-now",
  choices: [{ label: "Yes" }, { label: "No" }, { label: "Only the first shard" }],
  acceptsTypedAnswer: true,
  answeredBy: "card",
};

const approval: CeoPendingQuestion = {
  requestId: RuntimeRequestId.make("request-2"),
  kind: "approval",
  text: "Run the migration against production?",
  questionId: null,
  choices: [],
  acceptsTypedAnswer: false,
  answeredBy: "thread",
};

const card = (brief: CeoBriefState, pendingQuestion: CeoPendingQuestion | null): CeoCard => ({
  threadId: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  title: "Run the orders migration",
  reason: pendingQuestion === null ? "finished" : "waiting",
  since: "2026-12-11T15:00:00.000Z",
  runId: RunId.make("run-1"),
  briefKey: "key-1",
  skipped: false,
  question: pendingQuestion,
  questionUnread: false,
  brief,
});

describe("ceoCardAllows", () => {
  // The server's rules for a thread waiting on an answer; the phone's cards follow the same ones.
  it("lets an approval, or a question not read yet, be answered only in its thread", () => {
    const nothing = { settle: false, snooze: false, reply: false };
    expect(ceoCardAllows(card(writtenBrief, approval))).toEqual(nothing);
    expect(ceoCardAllows({ ...card(writtenBrief, null), questionUnread: true })).toEqual(nothing);
  });

  it("settles a waiting question only when the next message answers it, and takes a typed answer only where the question does", () => {
    expect(ceoCardAllows(card(writtenBrief, question))).toEqual({
      settle: false,
      snooze: true,
      reply: true,
    });
    expect(ceoCardAllows(card(writtenBrief, { ...question, acceptsTypedAnswer: false }))).toEqual({
      settle: false,
      snooze: true,
      reply: false,
    });
    expect(ceoCardAllows(card(writtenBrief, { ...question, answeredBy: "thread" }))).toEqual({
      settle: false,
      snooze: true,
      reply: false,
    });
    expect(ceoCardAllows(card(writtenBrief, { ...question, answeredBy: "message" }))).toEqual({
      settle: true,
      snooze: true,
      reply: true,
    });
    expect(ceoCardAllows(card(writtenBrief, null))).toEqual({
      settle: true,
      snooze: true,
      reply: true,
    });
  });
});

describe("ceoCardPicks", () => {
  it("answers a waiting question with its own choices, ahead of the brief's options", () => {
    expect(ceoCardPicks(card(writtenBrief, question))).toEqual([
      {
        action: { kind: "choice", index: 0 },
        label: "Yes",
        recommended: false,
        message: null,
        outsideEffect: null,
      },
      {
        action: { kind: "choice", index: 1 },
        label: "No",
        recommended: false,
        message: null,
        outsideEffect: null,
      },
      {
        action: { kind: "choice", index: 2 },
        label: "Only the first shard",
        recommended: false,
        message: null,
        outsideEffect: null,
      },
    ]);
  });

  it("offers the written brief's options with what each sends and does outside the thread, marking its pick, and nothing while the brief is written", () => {
    expect(ceoCardPicks(card(writtenBrief, null))).toEqual([
      {
        action: { kind: "option", index: 0 },
        label: "Run it in production",
        recommended: false,
        message: "Go ahead.",
        outsideEffect: 'Posts in #ops as you: "Running the orders migration now."',
      },
      {
        action: { kind: "option", index: 1 },
        label: "Wait for Monday",
        recommended: true,
        message: null,
        outsideEffect: null,
      },
    ]);
    expect(
      ceoCardPicks(card({ status: "writing", startedAt: "2026-12-11T15:00:00.000Z" }, null)),
    ).toEqual([]);
  });

  it("offers nothing to pick on an approval or a question not read yet, which only the thread can answer", () => {
    const allFour = briefWith([sends, callsItDone, waitsForMonday, looksLater], 0);
    expect(ceoCardPicks(card(allFour, approval))).toEqual([]);
    expect(ceoCardPicks({ ...card(allFour, null), questionUnread: true })).toEqual([]);
  });

  it("leaves out the options the server would turn down, keeping their numbers", () => {
    const allFour = briefWith([sends, callsItDone, waitsForMonday, looksLater], 0);
    // Answered only in the thread: nothing can be sent or settled from the card.
    expect(ceoCardPicks(card(allFour, { ...question, answeredBy: "thread" }))).toEqual([
      {
        action: { kind: "option", index: 2 },
        label: "Wait for Monday",
        recommended: false,
        message: null,
        outsideEffect: null,
      },
      {
        action: { kind: "option", index: 3 },
        label: "Look at it later",
        recommended: false,
        message: null,
        outsideEffect: null,
      },
    ]);
    // Choices only, and none to show: a message cannot answer it either.
    const choicesOnly = { ...question, acceptsTypedAnswer: false, choices: [] };
    expect(ceoCardPicks(card(allFour, choicesOnly)).map((pick) => pick.label)).toEqual([
      "Wait for Monday",
      "Look at it later",
    ]);
  });
});

describe("ceoLooseEndsFirst", () => {
  it("puts the loose ends nobody owns first, and among them what costs money, else keeps the writer's order", () => {
    const end = (
      what: string,
      kind: CeoLooseEnd["kind"],
      coveredBy: string | null,
    ): CeoLooseEnd => ({
      kind,
      what,
      evidence: "Checked the thread.",
      coveredBy,
    });
    const looseEnds = [
      end("Draft pull request waits on review", "pr", "The nightly review"),
      end("Test box left running", "resource", "The cleanup schedule"),
      end("Release notes not written", "followup", null),
      end("Preview database still up", "resource", null),
      end("Old branch not deleted", "branch", null),
    ];
    expect(ceoLooseEndsFirst(looseEnds).map((looseEnd) => looseEnd.what)).toEqual([
      "Preview database still up",
      "Release notes not written",
      "Old branch not deleted",
      "Test box left running",
      "Draft pull request waits on review",
    ]);
  });
});

describe("ceoSharedOutsideEffect", () => {
  it("says once what every pick does outside the thread when two or more all match, and nothing otherwise", () => {
    // The summary writer can't tell what an agent's step does, so it marks every option alike.
    const unchecked =
      "Not checked: written from the run summary, so what this does outside the thread is unknown.";
    const pick = (index: number, outsideEffect: string | null): CeoPick => ({
      action: { kind: "option", index },
      label: `Option ${index + 1}`,
      recommended: false,
      message: null,
      outsideEffect,
    });
    expect(
      ceoSharedOutsideEffect([pick(0, unchecked), pick(1, unchecked), pick(2, unchecked)]),
    ).toBe(unchecked);
    expect(
      ceoSharedOutsideEffect([pick(0, unchecked), pick(1, "Posts in #ops as you.")]),
    ).toBeNull();
    expect(
      ceoSharedOutsideEffect([
        pick(0, unchecked),
        pick(1, unchecked),
        pick(2, "Posts in #ops as you."),
      ]),
    ).toBeNull();
    expect(ceoSharedOutsideEffect([pick(0, unchecked), pick(1, null)])).toBeNull();
    expect(ceoSharedOutsideEffect([pick(0, null), pick(1, null)])).toBeNull();
    expect(ceoSharedOutsideEffect([pick(0, unchecked)])).toBeNull();
  });
});

describe("ceoAnswerStartsWork", () => {
  it("counts a choice, a reply and an option that sends a message; not a quiet option or a fixed action", () => {
    const written = card(writtenBrief, null);
    expect(ceoAnswerStartsWork(written, { kind: "option", index: 0 })).toBe(true);
    // "Wait for Monday" sends nothing; it only snoozes.
    expect(ceoAnswerStartsWork(written, { kind: "option", index: 1 })).toBe(false);
    expect(ceoAnswerStartsWork(written, { kind: "choice", index: 0 })).toBe(true);
    expect(ceoAnswerStartsWork(written, { kind: "reply", text: "Run it Monday." })).toBe(true);
    for (const kind of ["settle", "snooze", "skip", "open"] as const) {
      expect(ceoAnswerStartsWork(written, { kind })).toBe(false);
    }
  });
});

describe("ceoTallyKey", () => {
  it("counts an option as what it does, so one that only settles or snoozes is not sent", () => {
    const written = card(briefWith([sends, callsItDone, waitsForMonday, looksLater], 0), null);
    expect([0, 1, 2, 3].map((index) => ceoTallyKey(written, { kind: "option", index }))).toEqual([
      "sent",
      "settled",
      "snoozed",
      null,
    ]);
    expect(ceoTallyKey(written, { kind: "settle" })).toBe("settled");
    expect(ceoTallyKey(written, { kind: "skip" })).toBeNull();
  });
});

const lineCard = (threadId: string): CeoCard => ({
  ...card({ status: "queued" }, null),
  threadId: ThreadId.make(threadId),
  title: `Thread ${threadId}`,
  briefKey: `${threadId}-key`,
});

const lineOf = (cards: ReadonlyArray<CeoCard>, pending: CeoLine["pending"] = []): CeoLine => ({
  asOf: "2026-12-11T15:00:00.000Z",
  cards,
  toGo: cards.length,
  working: 3,
  pending,
  notes: [],
});

describe("ceoShownCard", () => {
  const [read, next, newer] = [lineCard("read"), lineCard("next"), lineCard("newer")];

  it("keeps the card being read when a newer one goes in front, until it is answered or skipped", () => {
    let view = ceoShownCard(lineOf([read, next]), NOTHING_SHOWN);
    expect(view.card).toBe(read);

    view = ceoShownCard(lineOf([newer, read, next]), view.shown);
    expect(view.card).toBe(read);
    // Nothing changed, so the hook keeping it does not render again.
    expect(ceoShownCard(lineOf([newer, read, next]), view.shown).shown).toBe(view.shown);

    // Answered: held off the line, so the front card shows.
    view = ceoShownCard(lineOf([newer, next]), view.shown);
    expect(view.card).toBe(newer);
    // Skipped: back of the line as a different card.
    const skipped = { ...newer, skipped: true };
    view = ceoShownCard(lineOf([next, skipped]), view.shown);
    expect(view.card).toBe(next);
  });

  it("moves on from a card skipped a second time, though it stays the same card at the back", () => {
    const [first, second] = [
      { ...lineCard("first"), skipped: true },
      { ...lineCard("second"), skipped: true },
    ];
    let view = ceoShownCard(lineOf([first, second]), NOTHING_SHOWN);
    expect(view.card).toBe(first);

    // The line moves it behind the other before the skip's answer is back.
    view = ceoShownCard(lineOf([second, first]), view.shown);
    expect(view.card).toBe(first);
    const skippedHere: CeoShown = { ...view.shown, done: ceoCardKey(first) };
    view = ceoShownCard(lineOf([second, first]), skippedHere);
    expect(view.card).toBe(second);
    // Or the answer comes first, while the line still has it in front.
    expect(ceoShownCard(lineOf([first, second]), skippedHere).card).toBe(second);

    // Once nothing else waits, it is read again like any other card.
    view = ceoShownCard(lineOf([first]), view.shown);
    expect(view.card).toBe(first);
    expect(view.shown).toEqual({ key: ceoCardKey(first), done: null, returnTo: null });
  });

  it("brings an undone card back once the line has taken the undo in, wherever it lands", () => {
    const undone = {
      actionId: "action-1",
      threadId: read.threadId,
      title: read.title,
      summary: "Settled",
      commitsAt: "2026-12-11T15:00:05.000Z",
    };
    const undoing: CeoShown = {
      key: ceoCardKey(next),
      done: null,
      returnTo: { threadId: read.threadId, actionId: "action-1" },
    };
    expect(ceoShownCard(lineOf([next], [undone]), undoing)).toEqual({
      card: next,
      shown: undoing,
    });
    // Another thread finishing while the undo is out does not end the wait.
    expect(ceoShownCard(lineOf([newer, next], [undone]), undoing).shown).toBe(undoing);

    const back = ceoShownCard(lineOf([newer, next, read]), undoing);
    expect(back.card).toBe(read);
    expect(back.shown).toEqual({ key: ceoCardKey(read), done: null, returnTo: null });

    // The undo came too late, so the card is not back: the one on screen stays, and the wait ends.
    const notBack = ceoShownCard(lineOf([newer, next]), undoing);
    expect(notBack.card).toBe(next);
    expect(notBack.shown).toEqual({ key: ceoCardKey(next), done: null, returnTo: null });
  });
});
