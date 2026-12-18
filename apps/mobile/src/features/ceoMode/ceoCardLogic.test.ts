import {
  type CeoActResult,
  type CeoAnyCard,
  type CeoBrief,
  type CeoBriefOption,
  type CeoCard,
  ceoCardId,
  type CeoFactoryCard,
  type CeoLine,
  type CeoLooseEnd,
  type CeoPendingAction,
  type CeoPendingQuestion,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  FactoryAskId,
  FactoryProjectId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  ceoActionClaims,
  ceoBriefNotice,
  ceoCardAllows,
  ceoCardChoices,
  ceoCardKey,
  ceoCardText,
  ceoFactoryChoices,
  ceoLooseEnds,
  type CeoSession,
  type CeoSessionEvent,
  ceoSessionReducer,
  ceoSessionSummary,
  ceoSharedOutsideEffect,
  ceoChimeStep,
  ceoSwipeAction,
  ceoSwipeBlocked,
  ceoSwipeDirection,
  type CeoTallyKind,
  ceoTallyKind,
  ceoUndoDeadlineMs,
  ceoUndoToasts,
  ceoVisibleCards,
  ceoWatchOnly,
  EMPTY_CEO_SESSION,
  NO_CEO_CHIMES,
} from "./ceoCardLogic";
import { ceoReadyViewModes, ceoViewModeToOpen } from "../../lib/ceoViewMode";

const T0 = Date.parse("2026-12-11T15:00:00.000Z");
const at = (secondsAfterT0: number) => new Date(T0 + secondsAfterT0 * 1000).toISOString();
const CARD = { width: 360, height: 560 };

function option(
  label: string,
  message: string | null,
  after: CeoBriefOption["after"],
  outsideEffect: string | null = null,
) {
  return {
    label,
    messageToThread: message,
    after,
    snoozeUntil: null,
    outsideEffect,
  } satisfies CeoBriefOption;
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
    questionUnread: false,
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

const run = (state: CeoSession, ...events: CeoSessionEvent[]) =>
  events.reduce(ceoSessionReducer, state);

const seen = (shown: CeoLine): CeoSessionEvent => ({ type: "line", line: shown });

const acting = (target: CeoAnyCard, clientActionId: string, skip = false): CeoSessionEvent => ({
  type: "acting",
  cardKey: ceoCardKey(target),
  clientActionId,
  skip,
});

const acted = (
  target: CeoAnyCard,
  clientActionId: string,
  result: CeoActResult,
  tally: CeoTallyKind | null,
): CeoSessionEvent => ({
  type: "acted",
  cardKey: ceoCardKey(target),
  clientActionId,
  result,
  tally,
});

const STALE: CeoActResult = {
  outcome: "stale",
  reason: "The thread changed since this card was shown.",
};
const SKIPPED: CeoActResult = { outcome: "done" };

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
  const before = line(at(0), [first, second]);
  // The machine holds a settled card off the line while the settle waits to commit.
  const waiting = line(at(0.2), [second], [pending("ceo-1", "a", at(5))]);

  it("shows the next card as soon as the user acts, before the machine answers", () => {
    const session = run(EMPTY_CEO_SESSION, seen(before), acting(first, "client-1"));

    expect(ceoVisibleCards(before, session)).toEqual([second]);
  });

  it("brings the card back when the user undoes the settle inside its window", () => {
    let session = run(
      EMPTY_CEO_SESSION,
      seen(before),
      acting(first, "client-1"),
      seen(waiting),
      acted(first, "client-1", settled, "settled"),
    );
    expect(ceoUndoToasts(waiting.pending, session.undoing)).toEqual(waiting.pending);
    expect(ceoSessionSummary(session)).toMatchObject({ cards: 1, settled: 1 });

    session = run(session, { type: "undoing", actionId: "ceo-1" });
    // The toast goes while the undo is on its way.
    expect(ceoUndoToasts(waiting.pending, session.undoing)).toEqual([]);

    const restored = line(at(1.6), [first, second]);
    session = run(session, seen(restored), {
      type: "undoAnswered",
      actionId: "ceo-1",
      undone: true,
    });
    expect(ceoVisibleCards(restored, session)).toEqual([first, second]);
    expect(ceoSessionSummary(session)).toBeNull();
    expect(session.flash).toBeNull();
  });

  it("keeps the card gone when the answer comes before the line that drops it", () => {
    let session = run(
      EMPTY_CEO_SESSION,
      seen(before),
      acting(first, "client-1"),
      acted(first, "client-1", settled, "settled"),
    );
    expect(ceoVisibleCards(before, session)).toEqual([second]);

    session = run(
      session,
      seen(waiting),
      { type: "undoing", actionId: "ceo-1" },
      { type: "undoAnswered", actionId: "ceo-1", undone: false },
    );
    expect(ceoVisibleCards(line(at(6), [second]), session)).toEqual([second]);
    expect(session.flash).toEqual({ kind: "tooLate" });
    expect(session.flashCount).toBe(1);
    expect(ceoSessionSummary(session)).toMatchObject({ cards: 1, settled: 1 });
  });

  it("keeps a settled card gone when another thread's news arrives first", () => {
    const third = card("c");
    // A third thread's brief finished; this line still has the card the user just settled.
    const unrelated = line(at(0.1), [first, second, third]);
    let session = run(
      EMPTY_CEO_SESSION,
      seen(before),
      acting(first, "client-1"),
      seen(unrelated),
      acted(first, "client-1", settled, "settled"),
    );
    expect(ceoVisibleCards(unrelated, session)).toEqual([second, third]);

    const held = line(at(0.2), [second, third], [pending("ceo-1", "a", at(5))]);
    session = run(session, seen(held));
    expect(ceoVisibleCards(held, session)).toEqual([second, third]);
  });

  it("shows an undo toast for every action waiting to commit, newest first", () => {
    const actions = [
      pending("ceo-1", "a", at(3)),
      pending("ceo-3", "c", at(5)),
      pending("ceo-2", "b", at(4)),
    ];

    expect(ceoUndoToasts(actions, new Set()).map((action) => action.actionId)).toEqual([
      "ceo-3",
      "ceo-2",
      "ceo-1",
    ]);
    expect(ceoUndoToasts(actions, new Set(["ceo-3"])).map((action) => action.actionId)).toEqual([
      "ceo-2",
      "ceo-1",
    ]);
  });

  it("puts a skipped card at the back at once and follows the line once it shows the skip", () => {
    let session = run(EMPTY_CEO_SESSION, seen(before), acting(first, "client-2", true));
    expect(ceoVisibleCards(before, session)).toEqual([second, first]);

    // The answer comes before the line that moves the card; it stays at the back meanwhile.
    session = run(session, acted(first, "client-2", SKIPPED, "skipped"));
    expect(ceoVisibleCards(before, session)).toEqual([second, first]);

    const skippedFirst = { ...first, skipped: true };
    const moved = line(at(0.3), [second, skippedFirst]);
    session = run(session, seen(moved));
    expect(ceoVisibleCards(moved, session)).toEqual([second, skippedFirst]);
    expect(ceoSessionSummary(session)).toMatchObject({ cards: 1, skipped: 1 });

    // From here the line decides the order again.
    const bothSkipped = line(at(9), [skippedFirst, { ...second, skipped: true }]);
    expect(ceoVisibleCards(bothSkipped, run(session, seen(bothSkipped)))).toEqual(
      bothSkipped.cards,
    );
  });

  it("keeps the only card on screen when the user skips it again", () => {
    // Skipped once already, and every other card answered: it is alone at the back.
    const only = card("a", { skipped: true });
    const alone = line(at(0), [only]);
    let session = run(EMPTY_CEO_SESSION, seen(alone), acting(only, "client-4", true));
    expect(ceoVisibleCards(alone, session)).toEqual([only]);

    // The line is already what the skip makes it, so the machine sends no new one.
    session = run(session, acted(only, "client-4", SKIPPED, "skipped"));
    expect(ceoVisibleCards(alone, session)).toEqual([only]);

    session = run(
      session,
      acting(only, "client-5", true),
      acted(only, "client-5", SKIPPED, "skipped"),
    );
    expect(ceoVisibleCards(alone, session)).toEqual([only]);
    // Each skip draws the card afresh, so it does not stay where the swipe threw it.
    expect(session.acts).toBe(2);
  });

  it("ignores a second tap on a card whose first action is still on its way", () => {
    let session = run(
      EMPTY_CEO_SESSION,
      seen(before),
      acting(first, "client-1"),
      acting(first, "client-2"),
    );
    expect(session.acts).toBe(1);

    // Had the second request gone out, the machine would turn it down: the first took the card.
    session = run(session, acted(first, "client-2", STALE, "settled"));
    expect(session.flash).toBeNull();
    expect(ceoVisibleCards(before, session)).toEqual([second]);

    session = run(session, acted(first, "client-1", settled, "settled"), seen(waiting));
    expect(ceoVisibleCards(waiting, session)).toEqual([second]);
    expect(ceoSessionSummary(session)).toMatchObject({ cards: 1, settled: 1 });
  });

  it("acts once on a card that is tapped while its swipe is still flying out", () => {
    const claims = ceoActionClaims();
    // The swipe claims the card as the drag commits; the tap lands during the fly-out.
    expect(claims.claim(ceoCardKey(first))).toBe(true);
    expect(claims.claim(ceoCardKey(first))).toBe(false);
    // The next card is free at once.
    expect(claims.claim(ceoCardKey(second))).toBe(true);

    // Once answered, a card that comes back can be acted on again.
    claims.release(ceoCardKey(first));
    expect(claims.claim(ceoCardKey(first))).toBe(true);

    // A swipe down that leaves the view stops everything after it.
    claims.leave();
    expect(claims.claim(ceoCardKey(card("c")))).toBe(false);
  });

  it("shows the card again with the reason when the thread moved on before the action", () => {
    const session = run(
      EMPTY_CEO_SESSION,
      seen(before),
      acting(first, "client-3"),
      acted(first, "client-3", STALE, "settled"),
    );

    expect(ceoVisibleCards(before, session)).toEqual([first, second]);
    expect(session.flash).toEqual({
      kind: "stale",
      reason: "The thread changed since this card was shown.",
    });
    expect(ceoSessionSummary(session)).toBeNull();
  });

  it("shows the card again when the request fails on the way", () => {
    const session = run(EMPTY_CEO_SESSION, seen(before), acting(first, "client-1"), {
      type: "actFailed",
      cardKey: ceoCardKey(first),
      clientActionId: "client-1",
      message: "The connection dropped.",
    });

    expect(ceoVisibleCards(before, session)).toEqual([first, second]);
    expect(session.flash).toEqual({ kind: "failed", message: "The connection dropped." });
  });
});

describe("the card on screen", () => {
  const threads = (shown: ReadonlyArray<CeoAnyCard>) => shown.map(ceoCardId);

  it("stays in front when its brief arrives saying to leave it settled, until the user acts", () => {
    const writing = card("a", {
      reason: "settled_too_early",
      brief: { status: "writing", startedAt: at(-5) },
    });
    const next = card("b");
    let session = run(EMPTY_CEO_SESSION, seen(line(at(0), [writing, next])));

    // The machine moves a card whose brief says to leave it settled behind the others.
    const leaveSettled = brief("a", {
      verdict: "settle",
      options: [option("Leave it settled", null, "settle")],
      recommended: 0,
    });
    const ready = { ...writing, brief: { status: "ready", brief: leaveSettled } } satisfies CeoCard;
    const moved = line(at(1), [next, ready]);
    session = run(session, seen(moved));
    expect(threads(ceoVisibleCards(moved, session))).toEqual(["a", "b"]);

    session = run(session, acting(ready, "client-1"));
    expect(threads(ceoVisibleCards(moved, session))).toEqual(["b"]);
  });

  it("keeps a thread that lands ahead of the card on screen waiting behind it", () => {
    let session = run(EMPTY_CEO_SESSION, seen(line(at(0), [card("a"), card("b")])));
    const asks = line(at(1), [card("q", { reason: "waiting" }), card("a"), card("b")]);
    session = run(session, seen(asks));

    expect(threads(ceoVisibleCards(asks, session))).toEqual(["a", "q", "b"]);
  });

  it("follows the line again once the card on screen is skipped elsewhere or leaves", () => {
    let session = run(EMPTY_CEO_SESSION, seen(line(at(0), [card("a"), card("b")])));
    // Skipped on another device: the line puts it at the back.
    const skippedElsewhere = line(at(1), [card("b"), card("a", { skipped: true })]);
    session = run(session, seen(skippedElsewhere));
    expect(threads(ceoVisibleCards(skippedElsewhere, session))).toEqual(["b", "a"]);

    // Its thread started working again, so it left the line.
    const left = line(at(2), [card("c"), card("a", { skipped: true })]);
    session = run(session, seen(left));
    expect(threads(ceoVisibleCards(left, session))).toEqual(["c", "a"]);
  });

  it("puts a card the user brings back with undo in front of the one on screen", () => {
    const first = card("a");
    const settled: CeoActResult = {
      outcome: "pending",
      actionId: "ceo-1",
      commitsAt: at(5),
      summary: "Settled",
    };
    let session = run(
      EMPTY_CEO_SESSION,
      seen(line(at(0), [first, card("b")])),
      acting(first, "client-1"),
      acted(first, "client-1", settled, "settled"),
      seen(line(at(0.2), [card("b")], [pending("ceo-1", "a", at(5))])),
      // A thread that asks a question lands at the head of the line while the toast is up.
      seen(
        line(at(1), [card("q", { reason: "waiting" }), card("b")], [pending("ceo-1", "a", at(5))]),
      ),
      { type: "undoing", actionId: "ceo-1" },
    );
    expect(session.shown).toBe("b");

    const restored = line(at(1.6), [card("q", { reason: "waiting" }), first, card("b")]);
    session = run(session, seen(restored), {
      type: "undoAnswered",
      actionId: "ceo-1",
      undone: true,
    });
    expect(threads(ceoVisibleCards(restored, session))).toEqual(["a", "q", "b"]);
  });
});

describe("the undo window", () => {
  // The machine stamped the action at T0 and commits it 5 seconds later, on its own clock.
  const commitsAt = at(5);

  it("lasts the machine's 5 seconds on a phone whose clock runs 7 seconds ahead", () => {
    const phoneAheadMs = 7_000;
    const deadline = ceoUndoDeadlineMs(commitsAt, {
      serverOffsetMs: -phoneAheadMs,
      lineAsOf: at(0),
      lineShownAtMs: T0 + phoneAheadMs,
    });

    // The phone reads T0 + 7 s when the toast appears.
    expect(deadline - (T0 + phoneAheadMs)).toBe(5_000);
  });

  it("counts the window from the line that carried it before the clocks are compared", () => {
    const shownAtMs = T0 + 63_000;
    const deadline = ceoUndoDeadlineMs(commitsAt, {
      serverOffsetMs: undefined,
      lineAsOf: at(0.2),
      lineShownAtMs: shownAtMs,
    });

    expect(deadline - shownAtMs).toBe(4_800);
  });
});

describe("what a card shows", () => {
  it("answers a waiting question's fixed choices directly instead of the brief's options", () => {
    const waiting = card("w", { reason: "waiting", question: question(["Postgres", "SQLite"]) });

    const answer = (label: string, index: number) => ({
      label,
      action: { kind: "choice", index },
      recommended: false,
      message: null,
      outsideEffect: null,
    });
    expect(ceoCardChoices(waiting)).toEqual([answer("Postgres", 0), answer("SQLite", 1)]);
  });

  it("takes only skip and open until CEO mode can read what the thread asks", () => {
    // The thread waits on a question the machine hasn't read yet; the brief still has options.
    const unread = card("w", { reason: "waiting", questionUnread: true });
    const allows = ceoCardAllows(unread);

    expect(allows).toEqual({ settle: false, snooze: false, reply: false, replyOff: "unread" });
    expect(ceoCardChoices(unread)).toEqual([]);
    // Right would settle and up would snooze: both spring back. Left skips and down leaves.
    expect(
      (["right", "up", "left", "down"] as const).map((way) =>
        ceoSwipeBlocked(way, { ...allows, skip: true }),
      ),
    ).toEqual([true, true, false, false]);

    // The next line carries the question it read; the card takes its answers again.
    const read = { ...unread, questionUnread: false, question: question(["Postgres", "SQLite"]) };
    expect(ceoCardAllows(read)).toEqual({
      settle: false,
      snooze: true,
      reply: true,
      replyOff: null,
    });
    expect(ceoSwipeBlocked("up", { ...ceoCardAllows(read), skip: true })).toBe(false);
    expect(ceoCardChoices(read).map((choice) => choice.label)).toEqual(["Postgres", "SQLite"]);
  });

  it("lets a device that may only watch this machine leave a card, and nothing else", () => {
    const open = ceoWatchOnly(ceoCardAllows(card("a")));
    expect(open).toEqual({ settle: false, snooze: false, reply: false, replyOff: null });
    expect(
      (["right", "up", "left", "down"] as const).map((way) =>
        ceoSwipeBlocked(way, { ...open, skip: false }),
      ),
    ).toEqual([true, true, true, false]);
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

  it("offers the brief's options with the writer's pick marked and what each one sends", () => {
    expect(
      ceoCardChoices(card("a")).map((choice) => [choice.label, choice.recommended, choice.message]),
    ).toEqual([
      ["Roll out to everyone", true, "Roll the flag out to 100% and watch errors."],
      ["Hold at 10%", false, "Keep the flag at 10% and check again tomorrow."],
      ["Leave it settled", false, null],
    ]);
  });

  it("marks an answer that acts outside the thread, and a settle swipe still only settles", () => {
    const posts = 'Posts on the community forum as you: "Version 2.4 is out."';
    const announce = card("r", {
      brief: {
        status: "ready",
        brief: brief("r", {
          options: [
            option("Publish now", "Publish the notes and post the announcement.", "keep", posts),
            option("Wait for Friday", "Hold the notes until Friday.", "snooze", "  "),
          ],
          recommended: 0,
        }),
      },
    });

    expect(ceoCardChoices(announce).map((choice) => [choice.label, choice.outsideEffect])).toEqual([
      ["Publish now", posts],
      ["Wait for Friday", null],
    ]);
    // The recommended answer would post in the user's name; the swipe never picks it.
    const swipe = ceoSwipeAction("right");
    expect(swipe).toEqual({ kind: "settle" });
    expect(ceoTallyKind(swipe, announce)).toBe("settled");
    expect(ceoSwipeBlocked("right", { ...ceoCardAllows(announce), skip: true })).toBe(false);
  });

  it("says once for the card what every answer does outside the thread when all of them match", () => {
    const answers = (...options: ReadonlyArray<CeoBriefOption>) =>
      ceoCardChoices(card("u", { brief: { status: "ready", brief: brief("u", { options }) } }));
    // The summary writer can't tell what an agent's step does, so it marks every answer alike.
    const unchecked =
      "Not checked: written from the run summary, so what this does outside the thread is unknown.";

    expect(
      ceoSharedOutsideEffect(
        answers(
          option("Merge it", "Merge the pull request.", "keep", unchecked),
          option("Leave it settled", null, "settle", ` ${unchecked}`),
        ),
      ),
    ).toBe(unchecked);
    // Answers that differ, or one that does nothing outside the thread, keep a line each.
    const posts = 'Posts on the community forum as you: "Version 2.4 is out."';
    expect(
      ceoSharedOutsideEffect(
        answers(
          option("Publish now", "Publish the notes.", "keep", posts),
          option("Wait for Friday", "Hold the notes.", "snooze", unchecked),
        ),
      ),
    ).toBeNull();
    expect(
      ceoSharedOutsideEffect(
        answers(
          option("Publish now", "Publish the notes.", "keep", posts),
          option("Leave it settled", null, "settle"),
        ),
      ),
    ).toBeNull();
    // A lone answer has nothing to repeat, so its line stays under it.
    expect(
      ceoSharedOutsideEffect(answers(option("Merge it", "Merge it.", "keep", unchecked))),
    ).toBeNull();
  });

  it("lists the loose ends nobody owns or that are left running first", () => {
    const end = (kind: CeoLooseEnd["kind"], what: string, coveredBy: string | null) =>
      ({ kind, what, evidence: "", coveredBy }) satisfies CeoLooseEnd;
    const looseEnds = [
      end("pr", "The docs pull request waits for review.", "the weekly docs schedule"),
      end("followup", "Tell the beta testers the fix shipped.", null),
      end("resource", "A preview server is still up.", "the cleanup thread"),
      end("resource", "A rented build machine is still running.", null),
      end("flag", "The new editor flag is at 10%.", " "),
    ];
    const shown = card("e", { brief: { status: "ready", brief: brief("e", { looseEnds }) } });

    expect(ceoLooseEnds(shown).map((loose) => loose.what)).toEqual([
      "A rented build machine is still running.",
      "Tell the beta testers the fix shipped.",
      "The new editor flag is at 10%.",
      "A preview server is still up.",
      "The docs pull request waits for review.",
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
    const loaded = ceoChimeStep(NO_CEO_CHIMES, line(at(0), [card("a"), card("b")]));
    expect(loaded.count).toBe(0);

    const cleared = ceoChimeStep(loaded, line(at(1), []));
    const arrived = ceoChimeStep(cleared, line(at(2), [card("c")]));
    expect(arrived.count).toBe(1);
    // The same cards again change nothing.
    expect(ceoChimeStep(arrived, line(at(3), [card("c")]))).toBe(arrived);
  });

  it("stays quiet when an undone card comes back to the empty line", () => {
    const loaded = ceoChimeStep(NO_CEO_CHIMES, line(at(0), [card("a")]));
    const cleared = ceoChimeStep(loaded, line(at(1), []));

    expect(ceoChimeStep(cleared, line(at(2), [card("a")])).count).toBe(0);
    // The same thread in a new state is a new card.
    expect(ceoChimeStep(cleared, line(at(2), [card("a", { briefKey: "a:run-2" })])).count).toBe(1);
  });

  it("stays quiet when the only card is skipped or turns out to have moved on", () => {
    const only = card("a");
    let chimes = ceoChimeStep(NO_CEO_CHIMES, line(at(0), [only]));
    // The screen is empty while each request is out, but the machine's line never is.
    chimes = ceoChimeStep(chimes, line(at(0.3), [{ ...only, skipped: true }]));
    chimes = ceoChimeStep(chimes, line(at(4), [card("a", { briefKey: "a:run-2" })]));
    expect(chimes.count).toBe(0);
  });

  it("opens in the device's last mode only while that mode is available", () => {
    const textOnly = ceoReadyViewModes(false);
    const withVoice = ceoReadyViewModes(true);
    expect(ceoViewModeToOpen(undefined, withVoice)).toBe("text");
    expect(ceoViewModeToOpen("text", textOnly)).toBe("text");
    // A phone without the voice build, or a machine without voice, opens in text.
    expect(ceoViewModeToOpen("voice", textOnly)).toBe("text");
    expect(ceoViewModeToOpen("readAloud", textOnly)).toBe("text");
    expect(ceoViewModeToOpen("voice", withVoice)).toBe("voice");
    expect(ceoViewModeToOpen("readAloud", withVoice)).toBe("readAloud");
  });
});

describe("factory cards on the phone", () => {
  const split: CeoFactoryCard = {
    askId: FactoryAskId.make("ask-split"),
    kind: "split_approval",
    cardKey: "ask-split|1",
    factoryProjectId: FactoryProjectId.make("factory-billing"),
    projectTitle: "Billing revamp",
    projectId: ProjectId.make("project-1"),
    leadThreadId: ThreadId.make("lead"),
    taskId: null,
    taskTitle: null,
    title: "Start Billing revamp? 2 tasks",
    body: "",
    pullRequestUrl: null,
    options: [
      { key: "start", label: "Start", outsideEffect: "Starts workers." },
      { key: "cancel", label: "Cancel", outsideEffect: null },
    ],
    recommended: "start",
    acceptsText: true,
    tasks: [],
    since: at(-120),
    skipped: false,
    position: 0,
  };
  const withSplit = (cards: ReadonlyArray<CeoCard>, pendingActions: CeoPendingAction[] = []) => ({
    ...line(at(0), cards, pendingActions),
    factory: [split],
  });

  it("takes options, a typed answer and skip, but no settle or snooze, and counts answers as sent", () => {
    expect(ceoCardAllows(split)).toEqual({
      settle: false,
      snooze: false,
      reply: true,
      replyOff: null,
    });
    expect(ceoCardAllows({ ...split, acceptsText: false }).replyOff).toBe("choices");
    expect(ceoTallyKind({ kind: "option", index: 0 }, split)).toBe("sent");
    expect(ceoTallyKind({ kind: "skip" }, split)).toBe("skipped");
    expect(
      ceoFactoryChoices(split, (_, key) =>
        key === "start" ? { label: "Starten", outsideEffect: "Startet Worker." } : null,
      ),
    ).toEqual([
      {
        label: "Starten",
        action: { kind: "option", index: 0 },
        recommended: true,
        message: null,
        outsideEffect: "Startet Worker.",
      },
      {
        label: "Cancel",
        action: { kind: "option", index: 1 },
        recommended: false,
        message: null,
        outsideEffect: null,
      },
    ]);
  });

  it("shows a factory card at its place, hides it while its answer waits, and brings it back on undo", () => {
    const a = card("a");
    let session = run(EMPTY_CEO_SESSION, seen(withSplit([a])));
    expect(ceoVisibleCards(withSplit([a]), session).map(ceoCardId)).toEqual(["ask-split", "a"]);

    session = run(session, acting(split, "client-1"));
    expect(ceoVisibleCards(withSplit([a]), session).map(ceoCardId)).toEqual(["a"]);
    const undoable: CeoPendingAction = {
      ...pending("action-1", "lead", at(5)),
      askId: split.askId,
    };
    const waiting = line(at(1), [a], [undoable]);
    session = run(
      session,
      acted(
        split,
        "client-1",
        { outcome: "pending", actionId: "action-1", commitsAt: at(5), summary: "Start" },
        "sent",
      ),
      seen(waiting),
    );
    expect(ceoVisibleCards(waiting, session).map(ceoCardId)).toEqual(["a"]);

    // Undone: the split comes back to the front once the line has it again.
    session = run(session, { type: "undoing", actionId: "action-1" });
    expect(session.returning).toBe("ask-split");
    const restored = withSplit([a]);
    session = run(session, seen(restored), {
      type: "undoAnswered",
      actionId: "action-1",
      undone: true,
    });
    expect(ceoVisibleCards(restored, session).map(ceoCardId)).toEqual(["ask-split", "a"]);
  });
});
