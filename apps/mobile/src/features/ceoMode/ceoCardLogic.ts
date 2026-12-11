import type {
  CeoActResult,
  CeoCard,
  CeoCardAction,
  CeoLine,
  CeoPendingAction,
} from "@t3tools/contracts";

/** Where a released card goes. Down leaves the card view; the others act on the card. */
export type CeoSwipeDirection = "right" | "left" | "up" | "down";

export interface CeoSwipeRelease {
  readonly translationX: number;
  readonly translationY: number;
  readonly velocityX: number;
  readonly velocityY: number;
}

// A drag commits past this share of the card's width sideways, or of its height up or down.
export const CEO_SWIPE_SIDEWAYS_SHARE = 0.32;
export const CEO_SWIPE_VERTICAL_SHARE = 0.2;
// A flick commits from a shorter drag when it moves this fast, in points per second.
const FLICK_VELOCITY = 900;
const FLICK_MIN_DISTANCE = 24;
// Before the card's first layout.
const FALLBACK_CARD_SIZE = { width: 320, height: 480 };

/**
 * The direction a released drag commits to, or null when the card springs back. The longer axis
 * decides; a flick back against the drag cancels it.
 */
export function ceoSwipeDirection(
  release: CeoSwipeRelease,
  card: { readonly width: number; readonly height: number },
): CeoSwipeDirection | null {
  "worklet";
  const sideways = Math.abs(release.translationX) >= Math.abs(release.translationY);
  const distance = sideways ? release.translationX : release.translationY;
  const velocity = sideways ? release.velocityX : release.velocityY;
  const extent = sideways
    ? (card.width > 0 ? card.width : FALLBACK_CARD_SIZE.width) * CEO_SWIPE_SIDEWAYS_SHARE
    : (card.height > 0 ? card.height : FALLBACK_CARD_SIZE.height) * CEO_SWIPE_VERTICAL_SHARE;
  const fast = Math.abs(velocity) >= FLICK_VELOCITY;
  if (fast && distance * velocity < 0) return null;
  const committed =
    Math.abs(distance) >= extent ||
    (fast && Math.abs(distance) >= FLICK_MIN_DISTANCE && distance * velocity > 0);
  if (!committed) return null;
  if (sideways) return distance > 0 ? "right" : "left";
  return distance > 0 ? "down" : "up";
}

/**
 * How far a drag along one direction has gone toward committing, 0 to 1, for the hint that fades
 * in on the card. `along` is the drag in that direction; `across` the drag on the other axis.
 */
export function ceoSwipeHintProgress(along: number, across: number, extent: number): number {
  "worklet";
  return along > 0 && along >= Math.abs(across) ? Math.min(1, along / Math.max(extent, 1)) : 0;
}

/**
 * What a swipe does: right settles, left skips, up snoozes to 8 AM tomorrow (the server's default
 * without a time). A swipe never sends: only a tap sends a message or answers a question.
 */
export function ceoSwipeAction(direction: Exclude<CeoSwipeDirection, "down">): CeoCardAction {
  switch (direction) {
    case "right":
      return { kind: "settle" };
    case "left":
      return { kind: "skip" };
    case "up":
      return { kind: "snooze" };
  }
}

/** One card's identity: the same thread in a new state is a new card. */
export function ceoCardKey(card: Pick<CeoCard, "threadId" | "briefKey">): string {
  return `${card.threadId}\n${card.briefKey}`;
}

export interface CeoCardChoice {
  readonly label: string;
  readonly action: Extract<CeoCardAction, { readonly kind: "option" | "choice" }>;
  readonly recommended: boolean;
}

/**
 * What a card can take, by the server's rules for a thread waiting on an answer: an approval
 * takes nothing (it is answered in the thread); a question can be settled only when the next
 * message answers it; a typed reply goes out as that message or as the question's own answer.
 */
export interface CeoCardAllows {
  readonly settle: boolean;
  readonly snooze: boolean;
  readonly reply: boolean;
  /** Why a typed reply is off: an approval, a question only the thread answers, or choices only. */
  readonly replyOff: "approval" | "thread" | "choices" | null;
}

export function ceoCardAllows(card: CeoCard): CeoCardAllows {
  const question = card.question;
  if (question === null) return { settle: true, snooze: true, reply: true, replyOff: null };
  if (question.kind === "approval") {
    return { settle: false, snooze: false, reply: false, replyOff: "approval" };
  }
  const reply =
    question.answeredBy === "message" ||
    (question.answeredBy === "card" && question.acceptsTypedAnswer && question.questionId !== null);
  return {
    settle: question.answeredBy === "message",
    snooze: true,
    reply,
    replyOff: reply ? null : question.answeredBy === "thread" ? "thread" : "choices",
  };
}

/**
 * The card's answer buttons. A question answered on the card with fixed choices shows those
 * choices and answers it directly, like a lock-screen quick reply; otherwise the brief's options,
 * best first, without the ones the server would turn down.
 */
export function ceoCardChoices(card: CeoCard): ReadonlyArray<CeoCardChoice> {
  const question = card.question;
  if (question?.kind === "approval") return [];
  if (
    question !== null &&
    question.answeredBy === "card" &&
    question.questionId !== null &&
    question.choices.length > 0
  ) {
    return question.choices.map((choice, index) => ({
      label: choice.label,
      action: { kind: "choice", index },
      recommended: false,
    }));
  }
  if (card.brief.status !== "ready") return [];
  const allows = ceoCardAllows(card);
  const { options, recommended } = card.brief.brief;
  return options.flatMap((option, index): ReadonlyArray<CeoCardChoice> => {
    const sends = (option.messageToThread?.trim() ?? "") !== "";
    const taken = sends
      ? allows.reply
      : option.after === "settle"
        ? allows.settle
        : option.after === "snooze"
          ? allows.snooze
          : true;
    if (!taken) return [];
    return [
      {
        label: option.label,
        action: { kind: "option", index },
        recommended: index === recommended,
      },
    ];
  });
}

export interface CeoCardText {
  /** The thread's title, unless the headline is the title (a quick brief with no run summary). */
  readonly title: string | null;
  readonly headline: string | null;
  /** What the thread needs from the user; null when the brief says nothing. */
  readonly needs: string | null;
  /** The open question, when the headline does not already say it. */
  readonly question: string | null;
}

export function ceoCardText(card: CeoCard): CeoCardText {
  const asked = card.question?.text ?? null;
  if (card.brief.status !== "ready") {
    return { title: card.title, headline: asked, needs: null, question: null };
  }
  const brief = card.brief.brief;
  const headline = brief.headline.trim();
  const needs = brief.needs.trim();
  const question = brief.pendingQuestion ?? asked;
  return {
    title: headline === card.title.trim() ? null : card.title,
    headline: brief.headline,
    needs: needs === "" || needs.toLowerCase() === "nothing" ? null : needs,
    question: question === null || question.trim() === headline ? null : question,
  };
}

/** The built-in writer that reuses the run summary and next-step pills checks nothing. */
const SUMMARY_WRITER_KIND = "summary";

export type CeoBriefNotice = "writing" | "failed" | "fallback";

/** A quiet line about the brief itself: still being written, failed, or only a quick fallback. */
export function ceoBriefNotice(card: CeoCard): CeoBriefNotice | null {
  switch (card.brief.status) {
    case "queued":
    case "writing":
      return "writing";
    case "failed":
      return "failed";
    case "ready":
      return card.brief.brief.writer.kind === SUMMARY_WRITER_KIND ? "fallback" : null;
  }
}

/**
 * The pending actions that get an undo toast, newest first. Each toast also leaves on its own at
 * `commitsAt`, when the action starts committing and undo would come too late.
 */
export function ceoUndoToasts(
  pending: ReadonlyArray<CeoPendingAction>,
  undoing: ReadonlySet<string>,
): ReadonlyArray<CeoPendingAction> {
  return pending
    .filter((action) => !undoing.has(action.actionId))
    .sort((left, right) => Date.parse(right.commitsAt) - Date.parse(left.commitsAt));
}

export type CeoTallyKind = "sent" | "settled" | "snoozed" | "skipped";

/** How an action counts in the wrap-up, judged by what the card offered when the user acted. */
export function ceoTallyKind(action: CeoCardAction, card: CeoCard): CeoTallyKind | null {
  switch (action.kind) {
    case "settle":
      return "settled";
    case "snooze":
      return "snoozed";
    case "skip":
      return "skipped";
    case "open":
      return null;
    case "choice":
    case "reply":
      return "sent";
    case "option": {
      const option =
        card.brief.status === "ready" ? card.brief.brief.options[action.index] : undefined;
      if (option === undefined) return null;
      if ((option.messageToThread?.trim() ?? "") !== "") return "sent";
      // An option with nothing to send and nothing after it puts the card at the back, like a skip.
      return option.after === "settle"
        ? "settled"
        : option.after === "snooze"
          ? "snoozed"
          : "skipped";
    }
  }
}

export type CeoFlash =
  | { readonly kind: "stale"; readonly reason: string }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "tooLate" };

interface CeoHiddenCard {
  /** The line the user acted on. */
  readonly actedOn: string | null;
  readonly resolved: boolean;
}

/**
 * What one visit to the card view did. A card the user acts on hides at once, so the next card
 * shows without waiting for the server, and stays hidden until a newer line accounts for the
 * action: gone while it waits to commit, at the back after a skip, back again after an undo.
 */
export interface CeoSession {
  readonly lineAsOf: string | null;
  readonly hidden: ReadonlyMap<string, CeoHiddenCard>;
  /** Undo requests in flight; their toasts hide meanwhile. */
  readonly undoing: ReadonlySet<string>;
  /** Each action taken this visit by its id; an undone one is removed. */
  readonly tally: ReadonlyMap<string, CeoTallyKind>;
  readonly flash: CeoFlash | null;
  /** Counts flashes, so the same message twice in a row still shows twice. */
  readonly flashCount: number;
}

export const EMPTY_CEO_SESSION: CeoSession = {
  lineAsOf: null,
  hidden: new Map(),
  undoing: new Set(),
  tally: new Map(),
  flash: null,
  flashCount: 0,
};

export type CeoSessionEvent =
  | { readonly type: "line"; readonly asOf: string }
  | { readonly type: "acting"; readonly cardKey: string }
  | {
      readonly type: "acted";
      readonly cardKey: string;
      readonly clientActionId: string;
      readonly result: CeoActResult;
      readonly tally: CeoTallyKind | null;
    }
  | { readonly type: "actFailed"; readonly cardKey: string; readonly message: string }
  | { readonly type: "undoing"; readonly actionId: string }
  | { readonly type: "undoAnswered"; readonly actionId: string; readonly undone: boolean }
  | { readonly type: "undoFailed"; readonly actionId: string; readonly message: string }
  | { readonly type: "flashSeen" };

function withoutKey<K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

function withEntry<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> {
  const next = new Map(map);
  next.set(key, value);
  return next;
}

function withFlash(state: CeoSession, flash: CeoFlash): CeoSession {
  return { ...state, flash, flashCount: state.flashCount + 1 };
}

function withoutMember<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  if (!set.has(value)) return set;
  const next = new Set(set);
  next.delete(value);
  return next;
}

export function ceoSessionReducer(state: CeoSession, event: CeoSessionEvent): CeoSession {
  switch (event.type) {
    case "line": {
      if (event.asOf === state.lineAsOf) return state;
      let hidden = state.hidden;
      for (const [key, card] of state.hidden) {
        if (card.resolved && card.actedOn !== event.asOf) hidden = withoutKey(hidden, key);
      }
      return { ...state, lineAsOf: event.asOf, hidden };
    }
    case "acting":
      return {
        ...state,
        hidden: withEntry(state.hidden, event.cardKey, {
          actedOn: state.lineAsOf,
          resolved: false,
        }),
      };
    case "acted": {
      const result = event.result;
      if (result.outcome === "stale") {
        return withFlash(
          { ...state, hidden: withoutKey(state.hidden, event.cardKey) },
          { kind: "stale", reason: result.reason },
        );
      }
      const card = state.hidden.get(event.cardKey);
      // The server publishes the line that accounts for an action before it answers, so it may
      // already be here.
      const hidden =
        card === undefined || card.actedOn !== state.lineAsOf
          ? withoutKey(state.hidden, event.cardKey)
          : withEntry(state.hidden, event.cardKey, { ...card, resolved: true });
      const tally =
        event.tally === null
          ? state.tally
          : withEntry(
              state.tally,
              result.outcome === "pending" ? result.actionId : `done:${event.clientActionId}`,
              event.tally,
            );
      return { ...state, hidden, tally };
    }
    case "actFailed":
      return withFlash(
        { ...state, hidden: withoutKey(state.hidden, event.cardKey) },
        { kind: "failed", message: event.message },
      );
    case "undoing": {
      const undoing = new Set(state.undoing);
      undoing.add(event.actionId);
      return { ...state, undoing };
    }
    case "undoAnswered": {
      const answered = {
        ...state,
        undoing: withoutMember(state.undoing, event.actionId),
        tally: event.undone ? withoutKey(state.tally, event.actionId) : state.tally,
      };
      return event.undone ? answered : withFlash(answered, { kind: "tooLate" });
    }
    case "undoFailed":
      return withFlash(
        { ...state, undoing: withoutMember(state.undoing, event.actionId) },
        { kind: "failed", message: event.message },
      );
    case "flashSeen":
      return state.flash === null ? state : { ...state, flash: null };
  }
}

/** The line's cards minus the ones acted on this visit that the server has not caught up with. */
export function ceoVisibleCards(line: CeoLine, session: CeoSession): ReadonlyArray<CeoCard> {
  if (session.hidden.size === 0) return line.cards;
  return line.cards.filter((card) => !session.hidden.has(ceoCardKey(card)));
}

export interface CeoSessionSummary {
  readonly cards: number;
  readonly sent: number;
  readonly settled: number;
  readonly snoozed: number;
  readonly skipped: number;
}

/** What this visit did, for its wrap-up line; null when the user did nothing. */
export function ceoSessionSummary(session: CeoSession): CeoSessionSummary | null {
  if (session.tally.size === 0) return null;
  const counts = { sent: 0, settled: 0, snoozed: 0, skipped: 0 };
  for (const kind of session.tally.values()) counts[kind] += 1;
  return { cards: session.tally.size, ...counts };
}

export interface CeoChimes {
  /** Cards on screen at the last step; null before the line first loads. */
  readonly shown: number | null;
  readonly seen: ReadonlySet<string>;
  /** How many chimes this visit has earned; the view plays one each time it grows. */
  readonly count: number;
}

export const NO_CEO_CHIMES: CeoChimes = { shown: null, seen: new Set(), count: 0 };

/**
 * A card no one has seen this visit arriving on the empty line earns a chime. The first load does
 * not, and neither does a card coming back after an undo or a refused action.
 */
export function ceoChimeStep(state: CeoChimes, cards: ReadonlyArray<CeoCard>): CeoChimes {
  const keys = cards.map(ceoCardKey);
  const fresh = keys.filter((key) => !state.seen.has(key));
  if (state.shown === cards.length && fresh.length === 0) return state;
  const chime = state.shown === 0 && fresh.length > 0;
  return {
    shown: cards.length,
    seen: fresh.length === 0 ? state.seen : new Set([...state.seen, ...fresh]),
    count: state.count + (chime ? 1 : 0),
  };
}
