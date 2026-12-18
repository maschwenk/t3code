import {
  type CeoActResult,
  type CeoAnyCard,
  type CeoCard,
  type CeoCardAction,
  ceoCardId,
  type CeoFactoryCard,
  type CeoLine,
  ceoLineCards,
  type CeoLooseEnd,
  type CeoPendingAction,
  isCeoFactoryCard,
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
 * Whether a committed drag springs back instead: right settles and up snoozes, which the card may
 * not take now, and left skips, which only someone who may act here can do. Down always leaves.
 */
export function ceoSwipeBlocked(
  direction: CeoSwipeDirection,
  allows: Pick<CeoCardAllows, "settle" | "snooze"> & { readonly skip: boolean },
): boolean {
  "worklet";
  return (
    (direction === "right" && !allows.settle) ||
    (direction === "up" && !allows.snooze) ||
    (direction === "left" && !allows.skip)
  );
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

/** One card's identity: the same thread, or factory ask, in a new state is a new card. */
export function ceoCardKey(card: CeoAnyCard): string {
  return isCeoFactoryCard(card)
    ? `${card.askId}\n${card.cardKey}`
    : `${card.threadId}\n${card.briefKey}`;
}

/** The card an undo entry is about: its factory ask, or its thread. */
export const ceoPendingCardId = (pending: Pick<CeoPendingAction, "askId" | "threadId">) =>
  pending.askId ?? pending.threadId;

/** The project, then the task when the factory card is about one. */
export const ceoFactoryHeading = (card: CeoFactoryCard) =>
  card.taskTitle === null ? card.projectTitle : `${card.projectTitle} · ${card.taskTitle}`;

/** What a factory card's fixed option says, translated; null keeps the server's English. */
export type CeoFactoryOptionText = (
  card: CeoFactoryCard,
  key: string,
) => { readonly label: string; readonly outsideEffect: string | null } | null;

/** A factory card's options as answer buttons. Each one only tells the factory, never a thread. */
export function ceoFactoryChoices(
  card: CeoFactoryCard,
  text: CeoFactoryOptionText,
): ReadonlyArray<CeoCardChoice> {
  return card.options.map((option, index) => {
    const shown = text(card, option.key);
    return {
      label: shown?.label ?? option.label,
      action: { kind: "option", index },
      recommended: option.key === card.recommended,
      message: null,
      outsideEffect: shown === null ? option.outsideEffect : shown.outsideEffect,
    };
  });
}

export interface CeoCardChoice {
  readonly label: string;
  readonly action: Extract<CeoCardAction, { readonly kind: "option" | "choice" }>;
  readonly recommended: boolean;
  /** What picking it sends to the thread's agent; null when it sends nothing beyond the label. */
  readonly message: string | null;
  /**
   * What picking it does outside the thread in the user's name, quoting any text it will post;
   * null when it stays inside the thread.
   */
  readonly outsideEffect: string | null;
}

/**
 * What a card can take, by the server's rules for a thread waiting on an answer: a question CEO
 * mode has not read, or an approval, takes nothing (open the thread instead); a question can be
 * settled only when the next message answers it; a typed reply goes out as that message or as
 * the question's own answer. Skip and open always work.
 */
export interface CeoCardAllows {
  readonly settle: boolean;
  readonly snooze: boolean;
  readonly reply: boolean;
  /**
   * Why a typed reply is off: a question CEO mode can't read yet, an approval, a question only the
   * thread answers, or choices only.
   */
  readonly replyOff: "unread" | "approval" | "thread" | "choices" | null;
}

export function ceoCardAllows(card: CeoAnyCard): CeoCardAllows {
  // A factory card has no thread to settle or snooze; some take a typed answer for the lead.
  if (isCeoFactoryCard(card)) {
    return {
      settle: false,
      snooze: false,
      reply: card.acceptsText,
      replyOff: card.acceptsText ? null : "choices",
    };
  }
  if (card.questionUnread) {
    return { settle: false, snooze: false, reply: false, replyOff: "unread" };
  }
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

/** A card's actions on a device that may only watch this machine: none that answer it. */
export function ceoWatchOnly(allows: CeoCardAllows): CeoCardAllows {
  return { ...allows, settle: false, snooze: false, reply: false };
}

/**
 * The card's answer buttons. A question answered on the card with fixed choices shows those
 * choices and answers it directly, like a lock-screen quick reply; otherwise the brief's options,
 * best first, without the ones the server would turn down.
 */
export function ceoCardChoices(card: CeoCard): ReadonlyArray<CeoCardChoice> {
  const question = card.question;
  if (card.questionUnread || question?.kind === "approval") return [];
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
      message: null,
      outsideEffect: null,
    }));
  }
  if (card.brief.status !== "ready") return [];
  const allows = ceoCardAllows(card);
  const { options, recommended } = card.brief.brief;
  return options.flatMap((option, index): ReadonlyArray<CeoCardChoice> => {
    const message = option.messageToThread?.trim() ?? "";
    const sends = message !== "";
    const taken = sends
      ? allows.reply
      : option.after === "settle"
        ? allows.settle
        : option.after === "snooze"
          ? allows.snooze
          : true;
    if (!taken) return [];
    const outsideEffect = option.outsideEffect?.trim() ?? "";
    return [
      {
        label: option.label,
        action: { kind: "option", index },
        recommended: index === recommended,
        message: sends ? message : null,
        outsideEffect: outsideEffect === "" ? null : outsideEffect,
      },
    ];
  });
}

/**
 * What every answer does outside the thread when two or more answers all say the same thing,
 * such as the summary writer's note that it could not check, so the card says it once above them
 * instead of under each one. Null when the answers differ, or there are fewer than two.
 */
export function ceoSharedOutsideEffect(choices: ReadonlyArray<CeoCardChoice>): string | null {
  const [first, ...rest] = choices;
  if (first === undefined || first.outsideEffect === null || rest.length === 0) return null;
  const shared = first.outsideEffect;
  return rest.every((choice) => choice.outsideEffect === shared) ? shared : null;
}

/**
 * The brief's loose ends, the ones nobody owns and the ones left running (rented machines,
 * sandboxes, background jobs, which cost money) first, each group in the writer's order.
 */
export function ceoLooseEnds(card: CeoCard): ReadonlyArray<CeoLooseEnd> {
  if (card.brief.status !== "ready") return [];
  const weight = (end: CeoLooseEnd) =>
    (ceoLooseEndUnowned(end) ? 2 : 0) + (end.kind === "resource" ? 1 : 0);
  return card.brief.brief.looseEnds
    .map((end, index) => ({ end, index }))
    .sort((left, right) => weight(right.end) - weight(left.end) || left.index - right.index)
    .map(({ end }) => end);
}

/** No schedule or other thread already owns it. */
export function ceoLooseEndUnowned(end: CeoLooseEnd): boolean {
  return (end.coveredBy?.trim() ?? "") === "";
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

/**
 * When a pending action's undo window closes, on this phone's clock. The machine stamps
 * `commitsAt` on its own clock, which can run seconds ahead of or behind the phone's. With the
 * offset measured when the phone connected, convert it; without one, count the window from the
 * line that carried the action, which the machine stamped at about the same moment.
 */
export function ceoUndoDeadlineMs(
  commitsAt: string,
  clock: {
    /** The machine's clock minus this phone's, when known. */
    readonly serverOffsetMs: number | undefined;
    readonly lineAsOf: string;
    /** When the phone first showed that line, on its own clock. */
    readonly lineShownAtMs: number;
  },
): number {
  const commitsAtMs = Date.parse(commitsAt);
  if (clock.serverOffsetMs !== undefined) return commitsAtMs - clock.serverOffsetMs;
  return clock.lineShownAtMs + (commitsAtMs - Date.parse(clock.lineAsOf));
}

export type CeoTallyKind = "sent" | "settled" | "snoozed" | "skipped";

/** How an action counts in the wrap-up, judged by what the card offered when the user acted. */
export function ceoTallyKind(action: CeoCardAction, card: CeoAnyCard): CeoTallyKind | null {
  if (isCeoFactoryCard(card)) {
    return action.kind === "skip"
      ? "skipped"
      : action.kind === "option" || action.kind === "reply"
        ? "sent"
        : null;
  }
  switch (action.kind) {
    case "settle":
      return "settled";
    case "snooze":
      return "snoozed";
    case "skip":
      return "skipped";
    case "refresh":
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

/**
 * A card the user acted on this visit, until the line shows what the action did. While its
 * request is out the card is gone, or at the back for a skip. Then a pending action keeps it gone
 * until the line holds the action or drops the card, and a skip keeps it at the back until the
 * line puts it there.
 */
type CeoHiddenCard =
  | {
      readonly phase: "acting";
      readonly clientActionId: string;
      readonly skip: boolean;
    }
  | { readonly phase: "pending"; readonly actionId: string }
  | { readonly phase: "skipped" };

/**
 * What one visit to the card view did. A card the user acts on leaves the top at once, so the
 * next card shows without waiting for the server, and stays out of the way until a line shows
 * what the action did: gone while it waits to commit, at the back after a skip, back again after
 * an undo or a refusal.
 */
export interface CeoSession {
  /** The latest line, which says whether each acted-on card is accounted for. */
  readonly line: CeoLine | null;
  readonly hidden: ReadonlyMap<string, CeoHiddenCard>;
  /** Undo requests in flight; their toasts hide meanwhile. */
  readonly undoing: ReadonlySet<string>;
  /** Each action taken this visit by its id; an undone one is removed. */
  readonly tally: ReadonlyMap<string, CeoTallyKind>;
  readonly flash: CeoFlash | null;
  /** Counts flashes, so the same message twice in a row still shows twice. */
  readonly flashCount: number;
  /** Counts actions, so a card that comes back to the top after one is drawn afresh. */
  readonly acts: number;
  /**
   * The thread whose card is on screen. It stays in front when the line reorders, such as when
   * its brief says to leave it settled or another thread lands ahead of it, so the card doesn't
   * change under the user's finger. It goes when the user acts on it, the line skips it, or it
   * leaves the line.
   */
  readonly shown: string | null;
  /** A card (`ceoCardId`) the user is bringing back with undo; it takes the front once it is back. */
  readonly returning: string | null;
}

export const EMPTY_CEO_SESSION: CeoSession = {
  line: null,
  hidden: new Map(),
  undoing: new Set(),
  tally: new Map(),
  flash: null,
  flashCount: 0,
  acts: 0,
  shown: null,
  returning: null,
};

export type CeoSessionEvent =
  | { readonly type: "line"; readonly line: CeoLine }
  | {
      readonly type: "acting";
      readonly cardKey: string;
      readonly clientActionId: string;
      readonly skip: boolean;
    }
  | {
      readonly type: "acted";
      readonly cardKey: string;
      readonly clientActionId: string;
      readonly result: CeoActResult;
      readonly tally: CeoTallyKind | null;
    }
  | {
      readonly type: "actFailed";
      readonly cardKey: string;
      readonly clientActionId: string;
      readonly message: string;
    }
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

/** Whether the line shows what the action did, so the card can follow the line again. */
function accountedFor(line: CeoLine, cardKey: string, hidden: CeoHiddenCard): boolean {
  if (hidden.phase === "acting") return false;
  const cards = ceoLineCards(line);
  const inLine = cards.some((card) => ceoCardKey(card) === cardKey);
  if (!inLine) return true;
  if (hidden.phase === "pending") {
    return line.pending.some((action) => action.actionId === hidden.actionId);
  }
  const last = cards[cards.length - 1];
  return last !== undefined && last.skipped && ceoCardKey(last) === cardKey;
}

/** Settles the hide for an answered action: gone once the line accounts for it. */
function settleHidden(state: CeoSession, cardKey: string, hidden: CeoHiddenCard): CeoSession {
  return state.line !== null && accountedFor(state.line, cardKey, hidden)
    ? { ...state, hidden: withoutKey(state.hidden, cardKey) }
    : { ...state, hidden: withEntry(state.hidden, cardKey, hidden) };
}

/** Whether an answer belongs to the action that moved the card, not a second tap on it. */
function movedCard(state: CeoSession, cardKey: string, clientActionId: string): boolean {
  const hidden = state.hidden.get(cardKey);
  return hidden?.phase === "acting" && hidden.clientActionId === clientActionId;
}

/** A card whose action was turned down or failed comes back to the front, where it was. */
function backInFront(state: CeoSession, cardKey: string): string | null {
  const card =
    state.line === null
      ? undefined
      : ceoLineCards(state.line).find((each) => ceoCardKey(each) === cardKey);
  return card === undefined ? state.shown : ceoCardId(card);
}

/**
 * Keeps the card on screen in front, or shows the line's first card once it has gone. A card the
 * user brings back with undo takes the front as soon as the line has it again.
 */
function keepShown(state: CeoSession): CeoSession {
  const line = state.line;
  if (line === null) return state;
  let returning = state.returning;
  let shown = state.shown;
  if (returning !== null) {
    const back = returning;
    if (ceoLineCards(line).some((card) => ceoCardId(card) === back)) {
      shown = back;
      returning = null;
    } else if (!line.pending.some((action) => ceoPendingCardId(action) === back)) {
      // The undo came too late, or the thread moved on: nothing comes back.
      returning = null;
    }
  }
  const first = ceoVisibleCards(line, { ...state, shown })[0];
  shown = first === undefined ? null : ceoCardId(first);
  return shown === state.shown && returning === state.returning
    ? state
    : { ...state, shown, returning };
}

export function ceoSessionReducer(state: CeoSession, event: CeoSessionEvent): CeoSession {
  const next = ceoSessionStep(state, event);
  return next === state ? state : keepShown(next);
}

function ceoSessionStep(state: CeoSession, event: CeoSessionEvent): CeoSession {
  switch (event.type) {
    case "line": {
      if (event.line === state.line) return state;
      let hidden = state.hidden;
      for (const [key, card] of state.hidden) {
        if (accountedFor(event.line, key, card)) hidden = withoutKey(hidden, key);
      }
      return { ...state, line: event.line, hidden };
    }
    case "acting": {
      // A second action while the first is still out is the same tap twice; the first one wins.
      if (state.hidden.get(event.cardKey)?.phase === "acting") return state;
      return {
        ...state,
        hidden: withEntry(state.hidden, event.cardKey, {
          phase: "acting",
          clientActionId: event.clientActionId,
          skip: event.skip,
        }),
        acts: state.acts + 1,
      };
    }
    case "acted": {
      const result = event.result;
      const moved = movedCard(state, event.cardKey, event.clientActionId);
      const tally =
        event.tally === null || result.outcome === "stale"
          ? state.tally
          : withEntry(
              state.tally,
              result.outcome === "pending" ? result.actionId : `done:${event.clientActionId}`,
              event.tally,
            );
      const tallied = { ...state, tally };
      // An answer to a second tap on a card says nothing about the card the first one moved.
      if (!moved) return tallied;
      if (result.outcome === "stale") {
        return withFlash(
          {
            ...tallied,
            hidden: withoutKey(state.hidden, event.cardKey),
            shown: backInFront(state, event.cardKey),
          },
          { kind: "stale", reason: result.reason },
        );
      }
      if (result.outcome === "pending") {
        return settleHidden(tallied, event.cardKey, {
          phase: "pending",
          actionId: result.actionId,
        });
      }
      const acting = state.hidden.get(event.cardKey);
      return acting?.phase === "acting" && acting.skip
        ? settleHidden(tallied, event.cardKey, { phase: "skipped" })
        : { ...tallied, hidden: withoutKey(state.hidden, event.cardKey) };
    }
    case "actFailed":
      if (!movedCard(state, event.cardKey, event.clientActionId)) return state;
      return withFlash(
        {
          ...state,
          hidden: withoutKey(state.hidden, event.cardKey),
          shown: backInFront(state, event.cardKey),
        },
        { kind: "failed", message: event.message },
      );
    case "undoing": {
      const undoing = new Set(state.undoing);
      undoing.add(event.actionId);
      const undone = state.line?.pending.find((action) => action.actionId === event.actionId);
      return {
        ...state,
        undoing,
        returning: undone === undefined ? state.returning : ceoPendingCardId(undone),
      };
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

/**
 * The line's cards as this visit shows them: the ones whose action the line hasn't caught up with
 * are left out, skipped ones wait at the back, and the card on screen stays in front unless the
 * line has skipped it.
 */
export function ceoVisibleCards(line: CeoLine, session: CeoSession): ReadonlyArray<CeoAnyCard> {
  const front: CeoAnyCard[] = [];
  const back: CeoAnyCard[] = [];
  for (const card of ceoLineCards(line)) {
    const hidden = session.hidden.get(ceoCardKey(card));
    if (hidden === undefined) front.push(card);
    else if (hidden.phase === "skipped" || (hidden.phase === "acting" && hidden.skip)) {
      back.push(card);
    }
  }
  const shown = front.findIndex((card) => ceoCardId(card) === session.shown && !card.skipped);
  if (shown > 0) front.unshift(...front.splice(shown, 1));
  return back.length === 0 ? front : [...front, ...back];
}

/**
 * The cards with an action out. A card is claimed before anything awaits, so a second tap on it,
 * or a tap while a swiped card flies out, does nothing until the first action is answered.
 */
export interface CeoActionClaims {
  /** Takes the card for one action; false while an action on it is out or the view is leaving. */
  readonly claim: (cardKey: string) => boolean;
  readonly release: (cardKey: string) => void;
  /** The view is on its way out, so nothing more acts. */
  readonly leave: () => void;
}

export function ceoActionClaims(): CeoActionClaims {
  const claimed = new Set<string>();
  let leaving = false;
  return {
    claim: (cardKey) => {
      if (leaving || claimed.has(cardKey)) return false;
      claimed.add(cardKey);
      return true;
    },
    release: (cardKey) => {
      claimed.delete(cardKey);
    },
    leave: () => {
      leaving = true;
    },
  };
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
 * A card no one has seen this visit arriving on the machine's empty line earns a chime. It reads
 * the line, not the cards on screen: a card the user just acted on leaves the screen before the
 * line catches up, and the line was never empty then. The first load does not chime, and neither
 * does a card coming back after an undo or a refused action.
 */
export function ceoChimeStep(state: CeoChimes, line: CeoLine): CeoChimes {
  const cards = ceoLineCards(line);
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
