import {
  type CeoBriefState,
  type CeoCard,
  type CeoLine,
  type CeoPendingQuestion,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ceoAnswerStartsWork,
  ceoCardKey,
  ceoCardPicks,
  ceoShownCard,
  NOTHING_SHOWN,
} from "./ceoCard.logic";

const writtenBrief: CeoBriefState = {
  status: "ready",
  brief: {
    verdict: "decide",
    confidence: "medium",
    headline: "The migration ran on staging.",
    needs: "Say whether to run it in production.",
    pendingQuestion: null,
    options: [
      {
        label: "Run it in production",
        messageToThread: "Go ahead.",
        after: "keep",
        snoozeUntil: null,
      },
      { label: "Wait for Monday", messageToThread: null, after: "snooze", snoozeUntil: null },
    ],
    recommended: 1,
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
  brief,
});

describe("ceoCardPicks", () => {
  it("answers a waiting question with its own choices, ahead of the brief's options", () => {
    expect(ceoCardPicks(card(writtenBrief, question))).toEqual([
      { action: { kind: "choice", index: 0 }, label: "Yes", recommended: false },
      { action: { kind: "choice", index: 1 }, label: "No", recommended: false },
      { action: { kind: "choice", index: 2 }, label: "Only the first shard", recommended: false },
    ]);
  });

  it("offers the written brief's options, marking its pick, and nothing while the brief is written", () => {
    expect(ceoCardPicks(card(writtenBrief, null))).toEqual([
      { action: { kind: "option", index: 0 }, label: "Run it in production", recommended: false },
      { action: { kind: "option", index: 1 }, label: "Wait for Monday", recommended: true },
    ]);
    expect(
      ceoCardPicks(card({ status: "writing", startedAt: "2026-12-11T15:00:00.000Z" }, null)),
    ).toEqual([]);
  });

  it("offers nothing to pick on an approval, which only the thread can answer", () => {
    expect(ceoCardPicks(card(writtenBrief, approval))).toEqual([]);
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

const lineCard = (threadId: string): CeoCard => ({
  ...card({ status: "queued" }, null),
  threadId: ThreadId.make(threadId),
  title: `Thread ${threadId}`,
  briefKey: `${threadId}-key`,
});

const lineOf = (cards: ReadonlyArray<CeoCard>): CeoLine => ({
  asOf: "2026-12-11T15:00:00.000Z",
  cards,
  toGo: cards.length,
  working: 3,
  pending: [],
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

  it("brings an undone card back once a newer line has it, wherever it lands", () => {
    const pressedOn = lineOf([next]);
    const undoing = {
      key: ceoCardKey(next),
      returnTo: { threadId: read.threadId, line: pressedOn },
    };
    expect(ceoShownCard(pressedOn, undoing)).toEqual({ card: next, shown: undoing });

    const back = ceoShownCard(lineOf([newer, next, read]), undoing);
    expect(back.card).toBe(read);
    expect(back.shown).toEqual({ key: ceoCardKey(read), returnTo: null });

    // The undo did not bring it back: the card on screen stays, and the wait ends.
    const notBack = ceoShownCard(lineOf([newer, next]), undoing);
    expect(notBack.card).toBe(next);
    expect(notBack.shown).toEqual({ key: ceoCardKey(next), returnTo: null });
  });
});
