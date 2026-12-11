import {
  type CeoActResult,
  type CeoBrief,
  type CeoBriefOption,
  type CeoCard,
  type CeoLine,
  type CeoPendingAction,
  type CeoPendingQuestion,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ceoBriefNotice,
  ceoCardAllows,
  ceoCardChoices,
  ceoCardKey,
  ceoCardText,
  type CeoSession,
  ceoSessionReducer,
  ceoSessionSummary,
  ceoChimeStep,
  ceoSwipeAction,
  ceoSwipeDirection,
  ceoTallyKind,
  ceoUndoToasts,
  ceoVisibleCards,
  EMPTY_CEO_SESSION,
  NO_CEO_CHIMES,
} from "./ceoCardLogic";
import { ceoViewModeToOpen } from "../../lib/ceoViewMode";

const T0 = Date.parse("2026-12-11T15:00:00.000Z");
const at = (secondsAfterT0: number) => new Date(T0 + secondsAfterT0 * 1000).toISOString();
const CARD = { width: 360, height: 560 };

function option(label: string, message: string | null, after: CeoBriefOption["after"]) {
  return { label, messageToThread: message, after, snoozeUntil: null } satisfies CeoBriefOption;
}

function brief(threadId: string, overrides: Partial<CeoBrief> = {}): CeoBrief {
  return {
    verdict: "decide",
    confidence: "high",
    headline: "The login fix is merged; the flag is still at 10%.",
    needs: "Pick how far to roll the flag out.",
    pendingQuestion: null,
    options: [
      option("Roll out to everyone", "Roll the flag out to 100% and watch errors.", "keep"),
      option("Hold at 10%", "Keep the flag at 10% and check again tomorrow.", "snooze"),
      option("Leave it settled", null, "settle"),
    ],
    recommended: 0,
    spokenText: "The login fix is merged.",
    snoozeUntil: null,
    wakeReason: null,
    looseEnds: [],
    factsDigest: "",
    unverified: [],
    threadId: ThreadId.make(threadId),
    briefKey: `${threadId}:run-1`,
    fromRunId: RunId.make(`${threadId}-run-1`),
    writtenAt: at(-60),
    writer: { kind: "opus-agent", modelSelection: null, durationMs: 140_000 },
    ...overrides,
  };
}

function card(threadId: string, overrides: Partial<CeoCard> = {}): CeoCard {
  return {
    threadId: ThreadId.make(threadId),
    projectId: ProjectId.make("project-1"),
    title: `Thread ${threadId}`,
    reason: "finished",
    since: at(-300),
    runId: RunId.make(`${threadId}-run-1`),
    briefKey: `${threadId}:run-1`,
    skipped: false,
    question: null,
    brief: { status: "ready", brief: brief(threadId) },
    ...overrides,
  };
}

function line(asOf: string, cards: ReadonlyArray<CeoCard>, pending: CeoPendingAction[] = []) {
  return {
    asOf,
    cards,
    toGo: cards.length,
    working: 18,
    pending,
    notes: [],
  } satisfies CeoLine;
}

function pending(actionId: string, threadId: string, commitsAt: string): CeoPendingAction {
  return {
    actionId,
    threadId: ThreadId.make(threadId),
    title: `Thread ${threadId}`,
    summary: "Settled",
    commitsAt,
  };
}

const question = (
  choices: ReadonlyArray<string>,
  overrides: Partial<CeoPendingQuestion> = {},
): CeoPendingQuestion => ({
  requestId: RuntimeRequestId.make("request-1"),
  kind: "question",
  text: "Which database should the migration target?",
  questionId: "q1",
  choices: choices.map((label) => ({ label })),
  acceptsTypedAnswer: true,
  answeredBy: "card",
  ...overrides,
});

const run = (state: CeoSession, ...events: Parameters<typeof ceoSessionReducer>[1][]) =>
  events.reduce(ceoSessionReducer, state);

describe("swiping a card", () => {
  it("settles on a right swipe, skips on a left swipe and snoozes to 8 AM on an up swipe", () => {
    const release = (translationX: number, translationY: number) =>
      ceoSwipeDirection({ translationX, translationY, velocityX: 0, velocityY: 0 }, CARD);

    expect(release(200, 10)).toBe("right");
    expect(release(-200, 10)).toBe("left");
    expect(release(10, -150)).toBe("up");
    expect(release(10, 150)).toBe("down");

    expect(ceoSwipeAction("right")).toEqual({ kind: "settle" });
    expect(ceoSwipeAction("left")).toEqual({ kind: "skip" });
    // No time: the server snoozes to 8 AM tomorrow in its own time zone.
    expect(ceoSwipeAction("up")).toEqual({ kind: "snooze" });
  });

  it("never sends a message or answers a question, whatever the direction", () => {
    for (const direction of ["right", "left", "up"] as const) {
      expect(["option", "choice", "reply"]).not.toContain(ceoSwipeAction(direction).kind);
    }
  });

  it("springs back from a short, slow drag", () => {
    expect(
      ceoSwipeDirection({ translationX: 60, translationY: 0, velocityX: 200, velocityY: 0 }, CARD),
    ).toBeNull();
    expect(
      ceoSwipeDirection(
        { translationX: 0, translationY: -60, velocityX: 0, velocityY: -300 },
        CARD,
      ),
    ).toBeNull();
  });

  it("commits a short drag that ends in a fast flick the same way", () => {
    expect(
      ceoSwipeDirection(
        { translationX: -40, translationY: 5, velocityX: -1400, velocityY: 0 },
        CARD,
      ),
    ).toBe("left");
  });

  it("cancels a long drag that is flicked back toward the middle", () => {
    expect(
      ceoSwipeDirection(
        { translationX: 220, translationY: 0, velocityX: -1500, velocityY: 0 },
        CARD,
      ),
    ).toBeNull();
  });

  it("follows the longer axis of a diagonal drag", () => {
    expect(
      ceoSwipeDirection({ translationX: 90, translationY: -160, velocityX: 0, velocityY: 0 }, CARD),
    ).toBe("up");
  });
});

describe("acting on a card and undoing it", () => {
  const first = card("a");
  const second = card("b");
  const settled: CeoActResult = {
    outcome: "pending",
    actionId: "ceo-1",
    commitsAt: at(5),
    summary: "Settled",
  };

  it("shows the next card as soon as the user acts, before the server answers", () => {
    const session = run(
      EMPTY_CEO_SESSION,
      { type: "line", asOf: at(0) },
      { type: "acting", cardKey: ceoCardKey(first) },
    );

    expect(ceoVisibleCards(line(at(0), [first, second]), session)).toEqual([second]);
  });

  it("brings the card back when the user undoes the settle inside its window", () => {
    // The server holds the card out of the line while the settle waits to commit.
    const waiting = line(at(0.2), [second], [pending("ceo-1", "a", at(5))]);
    let session = run(
      EMPTY_CEO_SESSION,
      { type: "line", asOf: at(0) },
      { type: "acting", cardKey: ceoCardKey(first) },
      { type: "line", asOf: waiting.asOf },
      {
        type: "acted",
        cardKey: ceoCardKey(first),
        clientActionId: "client-1",
        result: settled,
        tally: "settled",
      },
    );
    expect(ceoUndoToasts(waiting.pending, session.undoing)).toEqual(waiting.pending);
    expect(ceoSessionSummary(session)).toMatchObject({ cards: 1, settled: 1 });

    session = run(session, { type: "undoing", actionId: "ceo-1" });
    // The toast goes while the undo is on its way.
    expect(ceoUndoToasts(waiting.pending, session.undoing)).toEqual([]);

    session = run(
      session,
      { type: "line", asOf: at(1.6) },
      { type: "undoAnswered", actionId: "ceo-1", undone: true },
    );
    const restored = line(at(1.6), [first, second]);
    expect(ceoVisibleCards(restored, session)).toEqual([first, second]);
    expect(ceoSessionSummary(session)).toBeNull();
    expect(session.flash).toBeNull();
  });

  it("keeps the card gone and says so when the undo comes too late", () => {
    const session = run(
      EMPTY_CEO_SESSION,
      { type: "line", asOf: at(0) },
      { type: "acting", cardKey: ceoCardKey(first) },
      {
        type: "acted",
        cardKey: ceoCardKey(first),
        clientActionId: "client-1",
        result: settled,
        tally: "settled",
      },
      { type: "line", asOf: at(0.2) },
      { type: "undoing", actionId: "ceo-1" },
      { type: "undoAnswered", actionId: "ceo-1", undone: false },
    );

    expect(ceoVisibleCards(line(at(0.2), [second]), session)).toEqual([second]);
    expect(session.flash).toEqual({ kind: "tooLate" });
    expect(session.flashCount).toBe(1);
    expect(ceoSessionSummary(session)).toMatchObject({ cards: 1, settled: 1 });
  });

  it("stacks undo toasts newest first when several actions wait to commit", () => {
    const actions = [pending("ceo-1", "a", at(3)), pending("ceo-2", "b", at(5))];

    expect(ceoUndoToasts(actions, new Set()).map((action) => action.actionId)).toEqual([
      "ceo-2",
      "ceo-1",
    ]);
    expect(ceoUndoToasts(actions, new Set(["ceo-2"])).map((action) => action.actionId)).toEqual([
      "ceo-1",
    ]);
  });

  it("puts a skipped card back once the line moves it to the back", () => {
    let session = run(
      EMPTY_CEO_SESSION,
      { type: "line", asOf: at(0) },
      { type: "acting", cardKey: ceoCardKey(first) },
      {
        type: "acted",
        cardKey: ceoCardKey(first),
        clientActionId: "client-2",
        result: { outcome: "done" },
        tally: "skipped",
      },
    );
    // The answer came first; the card stays hidden until the line that moved it arrives.
    expect(ceoVisibleCards(line(at(0), [first, second]), session)).toEqual([second]);

    session = run(session, { type: "line", asOf: at(0.3) });
    const skippedFirst = { ...first, skipped: true };
    expect(ceoVisibleCards(line(at(0.3), [second, skippedFirst]), session)).toEqual([
      second,
      skippedFirst,
    ]);
    expect(ceoSessionSummary(session)).toMatchObject({ cards: 1, skipped: 1 });
  });

  it("shows the card again with the reason when the thread moved on before the action", () => {
    const session = run(
      EMPTY_CEO_SESSION,
      { type: "line", asOf: at(0) },
      { type: "acting", cardKey: ceoCardKey(first) },
      {
        type: "acted",
        cardKey: ceoCardKey(first),
        clientActionId: "client-3",
        result: { outcome: "stale", reason: "The thread changed since this card was shown." },
        tally: "settled",
      },
    );

    expect(ceoVisibleCards(line(at(0), [first, second]), session)).toEqual([first, second]);
    expect(session.flash).toEqual({
      kind: "stale",
      reason: "The thread changed since this card was shown.",
    });
    expect(ceoSessionSummary(session)).toBeNull();
  });

  it("shows the card again when the request fails on the way", () => {
    const session = run(
      EMPTY_CEO_SESSION,
      { type: "line", asOf: at(0) },
      { type: "acting", cardKey: ceoCardKey(first) },
      { type: "actFailed", cardKey: ceoCardKey(first), message: "The connection dropped." },
    );

    expect(ceoVisibleCards(line(at(0), [first, second]), session)).toEqual([first, second]);
    expect(session.flash).toEqual({ kind: "failed", message: "The connection dropped." });
  });
});

describe("what a card shows", () => {
  it("answers a waiting question's fixed choices directly instead of the brief's options", () => {
    const waiting = card("w", { reason: "waiting", question: question(["Postgres", "SQLite"]) });

    expect(ceoCardChoices(waiting)).toEqual([
      { label: "Postgres", action: { kind: "choice", index: 0 }, recommended: false },
      { label: "SQLite", action: { kind: "choice", index: 1 }, recommended: false },
    ]);
  });

  it("offers only the actions the server takes while a thread waits on an answer", () => {
    const waiting = (pending: CeoPendingQuestion) =>
      ceoCardAllows(card("w", { reason: "waiting", question: pending }));
    const thread = { questionId: null, acceptsTypedAnswer: false, answeredBy: "thread" } as const;

    expect(waiting(question(["Postgres", "SQLite"]))).toEqual({
      settle: false,
      snooze: true,
      reply: true,
      replyOff: null,
    });
    expect(waiting(question(["Yes", "No"], { acceptsTypedAnswer: false }))).toMatchObject({
      reply: false,
      replyOff: "choices",
    });
    expect(waiting(question([], { ...thread, answeredBy: "message" }))).toEqual({
      settle: true,
      snooze: true,
      reply: true,
      replyOff: null,
    });
    expect(waiting(question([], thread))).toEqual({
      settle: false,
      snooze: true,
      reply: false,
      replyOff: "thread",
    });
    expect(waiting(question([], { ...thread, kind: "approval" }))).toEqual({
      settle: false,
      snooze: false,
      reply: false,
      replyOff: "approval",
    });
  });

  it("drops the brief's options the server would turn down on a waiting card", () => {
    const labels = (pending: CeoPendingQuestion) =>
      ceoCardChoices(card("w", { reason: "waiting", question: pending })).map(
        (choice) => choice.label,
      );
    const thread = { questionId: null, acceptsTypedAnswer: false, answeredBy: "thread" } as const;

    // A typed answer can go out, but nothing settles the thread before the question has one.
    expect(labels(question([]))).toEqual(["Roll out to everyone", "Hold at 10%"]);
    expect(labels(question([], { ...thread, answeredBy: "message" }))).toEqual([
      "Roll out to everyone",
      "Hold at 10%",
      "Leave it settled",
    ]);
    expect(labels(question([], thread))).toEqual([]);
    expect(labels(question([], { ...thread, kind: "approval" }))).toEqual([]);
  });

  it("offers the brief's options with the writer's pick marked", () => {
    expect(ceoCardChoices(card("a")).map((choice) => [choice.label, choice.recommended])).toEqual([
      ["Roll out to everyone", true],
      ["Hold at 10%", false],
      ["Leave it settled", false],
    ]);
  });

  it("has no answer buttons while the brief is being written, only the fixed actions", () => {
    const writing = card("a", { brief: { status: "writing", startedAt: at(-20) } });

    expect(ceoCardChoices(writing)).toEqual([]);
    expect(ceoBriefNotice(writing)).toBe("writing");
    expect(ceoBriefNotice(card("a", { brief: { status: "queued" } }))).toBe("writing");
  });

  it("says when the brief failed or is only the quick fallback", () => {
    expect(
      ceoBriefNotice(
        card("a", {
          brief: { status: "failed", message: "The brief could not be written.", at: at(0) },
        }),
      ),
    ).toBe("failed");
    const quick = brief("a", {
      writer: { kind: "summary", modelSelection: null, durationMs: 900 },
    });
    expect(ceoBriefNotice(card("a", { brief: { status: "ready", brief: quick } }))).toBe(
      "fallback",
    );
    expect(ceoBriefNotice(card("a"))).toBeNull();
  });

  it("drops a needs line of nothing and a question the headline already asks", () => {
    const asked = "Which database should the migration target?";
    const text = ceoCardText(
      card("w", {
        question: question([]),
        brief: {
          status: "ready",
          brief: brief("w", { headline: asked, needs: "nothing", pendingQuestion: asked }),
        },
      }),
    );

    expect(text).toEqual({ title: "Thread w", headline: asked, needs: null, question: null });
  });

  it("shows the title once when a quick brief had no run summary to use as its headline", () => {
    const quick = brief("q", {
      headline: "Thread q",
      writer: { kind: "summary", modelSelection: null, durationMs: 900 },
    });

    expect(ceoCardText(card("q", { brief: { status: "ready", brief: quick } }))).toMatchObject({
      title: null,
      headline: "Thread q",
    });
    expect(ceoCardText(card("r")).title).toBe("Thread r");
  });
});

describe("the visit's wrap-up", () => {
  it("counts a picked option by what it does to the thread", () => {
    const shown = card("a");

    expect(ceoTallyKind({ kind: "option", index: 0 }, shown)).toBe("sent");
    expect(ceoTallyKind({ kind: "option", index: 2 }, shown)).toBe("settled");
    expect(ceoTallyKind({ kind: "reply", text: "Ship it" }, shown)).toBe("sent");
    expect(ceoTallyKind({ kind: "open" }, shown)).toBeNull();
  });

  it("chimes when a new card arrives on the empty line, not on the first load", () => {
    const loaded = ceoChimeStep(NO_CEO_CHIMES, [card("a"), card("b")]);
    expect(loaded.count).toBe(0);

    const cleared = ceoChimeStep(loaded, []);
    const arrived = ceoChimeStep(cleared, [card("c")]);
    expect(arrived.count).toBe(1);
    // Rendering the same cards again changes nothing.
    expect(ceoChimeStep(arrived, [card("c")])).toBe(arrived);
  });

  it("stays quiet when an undone card comes back to the empty line", () => {
    const loaded = ceoChimeStep(NO_CEO_CHIMES, [card("a")]);
    const cleared = ceoChimeStep(loaded, []);

    expect(ceoChimeStep(cleared, [card("a")]).count).toBe(0);
    // The same thread in a new state is a new card.
    expect(ceoChimeStep(cleared, [card("a", { briefKey: "a:run-2" })]).count).toBe(1);
  });

  it("opens in the device's last mode only while that mode is available", () => {
    expect(ceoViewModeToOpen(undefined)).toBe("text");
    expect(ceoViewModeToOpen("text")).toBe("text");
    expect(ceoViewModeToOpen("voice")).toBe("text");
  });
});
