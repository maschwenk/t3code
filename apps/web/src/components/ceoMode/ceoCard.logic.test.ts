import {
  type CeoBriefOption,
  type CeoBriefState,
  type CeoCard,
  ceoFactoryActionOf,
  type CeoFactoryCard,
  type CeoLine,
  type CeoLooseEnd,
  type CeoPendingQuestion,
  FactoryAskId,
  FactoryProjectId,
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
  ceoPendingCardId,
  ceoCardPicks,
  ceoLooseEndsFirst,
  type CeoPick,
  ceoSharedOutsideEffect,
  type CeoShown,
  ceoShownCard,
  ceoTallyKey,
  ceoVoicePendingAction,
  ceoVoiceTallyKey,
  NOTHING_SHOWN,
} from "./ceoCard.logic";
import { createCeoSessionTally } from "./ceoSessionTally";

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
      returnTo: { cardId: read.threadId, actionId: "action-1" },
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

describe("ceoShownCard while voice is on", () => {
  const [read, next, spoken] = [lineCard("read"), lineCard("next"), lineCard("spoken")];

  it("shows the card voice is on, so a spoken pick acts on the card on screen", () => {
    const view = ceoShownCard(lineOf([read, next, spoken]), NOTHING_SHOWN);
    expect(view.card).toBe(read);
    const following = ceoShownCard(lineOf([read, next, spoken]), view.shown, spoken.threadId);
    expect(following.card).toBe(spoken);
    // Voice turned off: the card it was on stays on screen.
    expect(ceoShownCard(lineOf([read, next, spoken]), following.shown).card).toBe(spoken);
  });

  it("keeps the voice's card when an undo brings another card back to the line", () => {
    const undone = {
      actionId: "action-1",
      threadId: read.threadId,
      title: read.title,
      summary: "Sent: Ship the fix",
      commitsAt: "2026-12-11T15:00:05.000Z",
    };
    const undoing: CeoShown = {
      key: ceoCardKey(next),
      done: null,
      returnTo: { cardId: read.threadId, actionId: undone.actionId },
    };
    expect(ceoShownCard(lineOf([next], [undone]), undoing, next.threadId).card).toBe(next);
    // The undo landed: the line has the card again, but voice still reads the other one.
    const landed = ceoShownCard(lineOf([read, next]), undoing, next.threadId);
    expect(landed.card).toBe(next);
    expect(landed.shown.returnTo).toBeNull();
  });

  it("falls back to the usual card while voice is between cards or on one the line dropped", () => {
    const shown = ceoShownCard(lineOf([read, next]), NOTHING_SHOWN).shown;
    expect(ceoShownCard(lineOf([read, next]), shown, spoken.threadId).card).toBe(read);
    expect(ceoShownCard(lineOf([read, next]), shown, null).card).toBe(read);
    expect(ceoShownCard(null, shown, read.threadId).card).toBeNull();
  });
});

describe("ceoVoicePendingAction", () => {
  const spoken = {
    key: "action-1:1",
    threadId: ThreadId.make("thread-1"),
    title: "Run the orders migration",
    outcome: "pending" as const,
    summary: "Sending option one: run it in production.",
    actionId: "action-1",
    undoUntilMs: Date.parse("2026-12-11T15:00:05.000Z"),
  };
  const listed = {
    actionId: "action-1",
    threadId: spoken.threadId,
    title: spoken.title,
    summary: "Sent: Run it in production",
    commitsAt: "2026-12-11T15:00:05.000Z",
  };

  it("undoes what voice did through the line's own entry, so one Undo cancels it", () => {
    expect(ceoVoicePendingAction(spoken, lineOf([], [listed]))).toBe(listed);
  });

  it("offers no undo once the line drops the action: it committed or was undone already", () => {
    expect(ceoVoicePendingAction(spoken, lineOf([]))).toBeNull();
    expect(ceoVoicePendingAction(spoken, null)).toBeNull();
  });

  it("offers no undo for a skip that is already done, or for a request that changed nothing", () => {
    const done = { ...spoken, outcome: "done" as const, actionId: null, undoUntilMs: null };
    const stale = { ...spoken, outcome: "stale" as const, actionId: null, undoUntilMs: null };
    expect(ceoVoicePendingAction(done, lineOf([], [listed]))).toBeNull();
    expect(ceoVoicePendingAction(stale, lineOf([], [listed]))).toBeNull();
    expect(ceoVoicePendingAction(null, lineOf([], [listed]))).toBeNull();
  });
});

describe("what the voice did, in the session's count", () => {
  const acted = card(briefWith([sends, waitsForMonday, callsItDone, looksLater], 0), null);
  const voiceDid = (summary: string, actionId = "action-1") => ({
    key: `${actionId}:1`,
    threadId: acted.threadId,
    title: acted.title,
    outcome: "pending" as const,
    summary,
    actionId,
    undoUntilMs: Date.parse("2026-12-11T15:00:05.000Z"),
  });

  it("counts a picked option as what it does, as an answer on the page would", () => {
    expect(ceoVoiceTallyKey(voiceDid("Run it in production"), acted)).toBe("sent");
    expect(ceoVoiceTallyKey(voiceDid("Wait for Monday"), acted)).toBe("snoozed");
    expect(ceoVoiceTallyKey(voiceDid("Call it done"), acted)).toBe("settled");
    expect(ceoVoiceTallyKey(voiceDid("Look at it later"), acted)).toBeNull();
    expect(ceoVoiceTallyKey(voiceDid("Run it in production, then snooze"), acted)).toBe("sent");
    expect(ceoVoiceTallyKey(voiceDid("Look at it later, then snooze"), acted)).toBe("snoozed");
  });

  it("counts the fixed actions and typed answers by the server's summary", () => {
    expect(ceoVoiceTallyKey(voiceDid("Settled"), acted)).toBe("settled");
    expect(ceoVoiceTallyKey(voiceDid("Snoozed until 8 AM"), null)).toBe("snoozed");
    expect(ceoVoiceTallyKey(voiceDid("Answered: Only the first shard"), null)).toBe("sent");
    expect(ceoVoiceTallyKey(voiceDid("Sent: Ship it, then snooze"), null)).toBe("sent");
  });

  it("counts nothing for a skip, a request that changed nothing, or an option on an unknown card", () => {
    const done = { ...voiceDid("Skipped"), outcome: "done" as const, actionId: null };
    const stale = { ...voiceDid("The thread moved on"), outcome: "stale" as const, actionId: null };
    expect(ceoVoiceTallyKey(done, acted)).toBeNull();
    expect(ceoVoiceTallyKey(stale, acted)).toBeNull();
    expect(ceoVoiceTallyKey(voiceDid("Run it in production"), null)).toBeNull();
  });

  it("counts a spoken factory answer as sent, never by what its lead thread's card offers", () => {
    // The factory card's lead thread is `acted`, whose own "Call it done" option would settle.
    const askId = FactoryAskId.make("ask-merge");
    const factoryDid = { ...voiceDid("Call it done", "action-9"), askId };
    expect(ceoVoiceTallyKey(factoryDid, acted)).toBe("sent");

    const tally = createCeoSessionTally();
    tally.seeLine(lineOf([acted]));
    tally.countVoice(factoryDid);
    tally.seeLine({
      ...lineOf([acted]),
      notes: [
        {
          id: "note-9",
          actionId: "action-9",
          title: "Billing revamp · Export invoices as CSV",
          threadId: acted.threadId,
          askId,
          at: acted.since,
          kind: "sent" as const,
          text: "Call it done",
        },
      ],
    });
    expect(tally.getSnapshot()).toEqual({ sent: 1, settled: 0, snoozed: 0 });
  });

  it("counts each spoken action once, against a card the line already dropped, and takes an undone one back", () => {
    const tally = createCeoSessionTally();
    tally.seeLine(lineOf([acted]));
    // The action leaves the line before the voice's event about it arrives.
    const receipt = (actionId: string) => ({
      id: actionId,
      actionId,
      title: acted.title,
      threadId: acted.threadId,
      at: acted.since,
      kind: "sent" as const,
      text: "Sent",
    });
    tally.seeLine({ ...lineOf([]), notes: [receipt("action-1")] });
    tally.countVoice(voiceDid("Run it in production", "action-1"));
    tally.countVoice(voiceDid("Run it in production", "action-1"));
    tally.countVoice(voiceDid("Call it done", "action-2"));
    expect(tally.getSnapshot()).toEqual({ sent: 1, settled: 0, snoozed: 0 });
    tally.seeLine({ ...lineOf([]), notes: [receipt("action-1"), receipt("action-2")] });
    tally.count("action-3", "snoozed");
    expect(tally.getSnapshot()).toEqual({ sent: 1, settled: 1, snoozed: 1 });
    tally.undone("action-1");
    expect(tally.getSnapshot()).toEqual({ sent: 0, settled: 1, snoozed: 1 });
  });
});

describe("ceoShownCard with factory cards", () => {
  const [read, next] = [lineCard("read"), lineCard("next")];
  const split: CeoFactoryCard = {
    askId: FactoryAskId.make("ask-split"),
    kind: "split_approval",
    cardKey: "ask-split|1",
    factoryProjectId: FactoryProjectId.make("factory-billing"),
    projectTitle: "Billing revamp",
    projectId: read.projectId,
    leadThreadId: ThreadId.make("thread-lead"),
    taskId: null,
    taskTitle: null,
    title: "Start Billing revamp? 2 tasks",
    body: "",
    pullRequestUrl: null,
    options: [{ key: "start", label: "Start", outsideEffect: null }],
    recommended: "start",
    acceptsText: true,
    tasks: [],
    since: "2026-12-11T15:00:00.000Z",
    skipped: false,
    position: 1,
  };
  const withSplit = (cards: ReadonlyArray<CeoCard>, pending: CeoLine["pending"] = []) => ({
    ...lineOf(cards, pending),
    factory: [split],
  });

  it("puts a factory card at its place in the line and follows the voice to it by its ask", () => {
    const view = ceoShownCard(withSplit([read, next]), NOTHING_SHOWN);
    expect(view.card).toBe(read);
    expect(ceoShownCard(withSplit([read, next]), view.shown, split.askId).card).toBe(split);
  });

  it("brings an undone factory answer back by its ask, not its lead thread", () => {
    const undone = {
      actionId: "action-split",
      threadId: split.leadThreadId,
      askId: split.askId,
      title: "Billing revamp",
      summary: "Start",
      commitsAt: "2026-12-11T15:00:05.000Z",
    };
    const undoing: CeoShown = {
      key: ceoCardKey(read),
      done: ceoCardKey(read),
      returnTo: { cardId: ceoPendingCardId(undone), actionId: undone.actionId },
    };
    expect(ceoShownCard(withSplit([next]), undoing).card).toBe(split);
  });

  it("maps the card's numbered answers, typed notes and skip onto the factory's calls", () => {
    expect(ceoFactoryActionOf(split, { kind: "option", index: 0 })).toEqual({
      kind: "option",
      key: "start",
    });
    expect(ceoFactoryActionOf(split, { kind: "option", index: 3 })).toBeNull();
    expect(ceoFactoryActionOf(split, { kind: "reply", text: "Fewer tasks" })).toEqual({
      kind: "reply",
      text: "Fewer tasks",
    });
    expect(
      ceoFactoryActionOf({ ...split, acceptsText: false }, { kind: "reply", text: "x" }),
    ).toBeNull();
    expect(ceoFactoryActionOf(split, { kind: "settle" })).toBeNull();
    expect(ceoFactoryActionOf(split, { kind: "skip" })).toEqual({ kind: "skip" });
  });
});
