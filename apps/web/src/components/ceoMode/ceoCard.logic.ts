import type { CeoVoiceAction } from "@t3tools/client-runtime/ceo-voice";
import {
  CEO_OPTION_KEYBINDING_COMMANDS,
  type CeoAnyCard,
  type CeoBriefOption,
  type CeoCard,
  type CeoCardAction,
  ceoCardId,
  type CeoFactoryAction,
  type CeoFactoryCard,
  type CeoLine,
  ceoLineCards,
  type CeoLooseEnd,
  type CeoOptionKeybindingCommand,
  type CeoPendingAction,
  isCeoFactoryCard,
  type KeybindingCommand,
} from "@t3tools/contracts";

/** A skip, or a new state of the thread or the ask, makes a different card. */
export const ceoCardKey = (card: CeoAnyCard) =>
  isCeoFactoryCard(card)
    ? `factory:${card.askId}:${card.cardKey}:${card.skipped}`
    : `${card.threadId}:${card.briefKey}:${card.skipped}`;

/** The card an undo entry is about: its factory ask, or its thread. */
export const ceoPendingCardId = (pending: Pick<CeoPendingAction, "askId" | "threadId">) =>
  pending.askId ?? pending.threadId;

/** The card's one line in "up next" and the thread pane: a factory card's project, task and ask. */
export const ceoCardTitle = (card: CeoAnyCard) =>
  isCeoFactoryCard(card) ? `${ceoFactoryHeading(card)}: ${card.title}` : card.title;

/** The project, then the task when the factory card is about one. */
export const ceoFactoryHeading = (card: CeoFactoryCard) =>
  card.taskTitle === null ? card.projectTitle : `${card.projectTitle} · ${card.taskTitle}`;

/** Which card is on screen, kept from render to render. */
export interface CeoShown {
  readonly key: string | null;
  /**
   * The card last answered or skipped here. Skipping a card that was already skipped leaves it
   * the same card at the back of the line, so the key alone would keep it on screen.
   */
  readonly done: string | null;
  /** After an undo: that card (`ceoCardId`), once the line no longer holds the undone action. */
  readonly returnTo: { readonly cardId: string; readonly actionId: string } | null;
}

export const NOTHING_SHOWN: CeoShown = { key: null, done: null, returnTo: null };

/**
 * The card to show: the one on screen stays while in line, so a card arriving in front never takes
 * its keys; once answered, skipped or gone, the front card shows (one done here only when nothing
 * else waits), and an undone card comes back once the line takes the undo in. While voice is on,
 * the card it is on (`follow`) wins. Returns `shown` itself when nothing changed.
 */
export function ceoShownCard(
  line: CeoLine | null,
  shown: CeoShown,
  follow: string | null = null,
): { readonly card: CeoAnyCard | null; readonly shown: CeoShown } {
  const cards = line === null ? [] : ceoLineCards(line);
  const followed =
    follow === null ? undefined : cards.find((candidate) => ceoCardId(candidate) === follow);
  const { returnTo } = shown;
  const back =
    returnTo === null || followed !== undefined
      ? undefined
      : cards.find((card) => ceoCardId(card) === returnTo.cardId);
  const kept =
    shown.key === null || shown.key === shown.done
      ? undefined
      : cards.find((card) => ceoCardKey(card) === shown.key);
  const card =
    followed ??
    back ??
    kept ??
    cards.find((candidate) => ceoCardKey(candidate) !== shown.done) ??
    cards[0] ??
    null;
  const stillReturning =
    returnTo !== null &&
    followed === undefined &&
    back === undefined &&
    line !== null &&
    line.pending.some((pending) => pending.actionId === returnTo.actionId);
  const key = card === null ? shown.key : ceoCardKey(card);
  // Once the done card is the one on screen, it is being read again and stays like any other.
  const done = key === shown.done ? null : shown.done;
  if (key === shown.key && done === shown.done && (returnTo === null || stillReturning)) {
    return { card, shown };
  }
  return { card, shown: { key, done, returnTo: stillReturning ? returnTo : null } };
}

/**
 * The undo entry for what voice just did: the line's own entry, which the server lists before it
 * tells the voice and drops once the action commits or is undone.
 */
export function ceoVoicePendingAction(
  action: CeoVoiceAction | null,
  line: CeoLine | null,
): CeoPendingAction | null {
  if (action === null || action.outcome !== "pending" || action.actionId === null) return null;
  return line?.pending.find((pending) => pending.actionId === action.actionId) ?? null;
}

/**
 * What a card can take, by the server's rules (the phone's cards use the same): a question not
 * read yet or an approval is answered only in its thread, a question settles only once the next
 * message answers it, and a typed reply goes out as that message or as the question's own answer.
 */
export interface CeoCardAllows {
  readonly settle: boolean;
  readonly snooze: boolean;
  readonly reply: boolean;
}

const NOTHING_ALLOWED: CeoCardAllows = { settle: false, snooze: false, reply: false };

export function ceoCardAllows(card: CeoAnyCard): CeoCardAllows {
  // A factory card has no thread to settle or snooze; some take a typed answer for the lead.
  if (isCeoFactoryCard(card)) return { settle: false, snooze: false, reply: card.acceptsText };
  if (card.questionUnread) return NOTHING_ALLOWED;
  const question = card.question;
  if (question === null) return { settle: true, snooze: true, reply: true };
  if (question.kind === "approval") return NOTHING_ALLOWED;
  return {
    settle: question.answeredBy === "message",
    snooze: true,
    reply:
      question.answeredBy === "message" ||
      (question.answeredBy === "card" &&
        question.acceptsTypedAnswer &&
        question.questionId !== null),
  };
}

/** One numbered answer on a card. */
export interface CeoPick {
  readonly action: Extract<CeoCardAction, { readonly kind: "option" | "choice" }>;
  readonly label: string;
  readonly recommended: boolean;
  /** What picking it sends the thread's agent as the user's message; null when it sends none. */
  readonly message: string | null;
  /** What picking it makes the agent do outside the thread in the user's name; null for nothing. */
  readonly outsideEffect: string | null;
}

const sendsMessage = (option: CeoBriefOption) => (option.messageToThread?.trim() ?? "") !== "";

/**
 * The card's numbered answers. A question answered on the card with fixed choices is answered
 * with those choices directly, as a lock-screen quick reply does; otherwise they are the brief's
 * options, once it is written, without the ones the card cannot take.
 */
export function ceoCardPicks(card: CeoCard): ReadonlyArray<CeoPick> {
  const question = card.question;
  if (card.questionUnread || question?.kind === "approval") return [];
  if (question?.answeredBy === "card" && question.questionId !== null) {
    const choices = question.choices;
    if (choices.length > 0) {
      return choices.map((choice, index) => ({
        action: { kind: "choice", index },
        label: choice.label,
        recommended: false,
        message: null,
        outsideEffect: null,
      }));
    }
  }
  if (card.brief.status !== "ready") return [];
  const allows = ceoCardAllows(card);
  const { options, recommended } = card.brief.brief;
  return options.flatMap((option, index): ReadonlyArray<CeoPick> => {
    const message = sendsMessage(option) ? option.messageToThread : null;
    const taken =
      message !== null
        ? allows.reply
        : option.after === "settle"
          ? allows.settle
          : option.after === "snooze"
            ? allows.snooze
            : true;
    if (!taken) return [];
    return [
      {
        action: { kind: "option", index },
        label: option.label,
        recommended: recommended === index,
        message,
        outsideEffect: (option.outsideEffect?.trim() ?? "") === "" ? null : option.outsideEffect,
      },
    ];
  });
}

/**
 * What every pick does outside the thread when there are two or more and they all say the same,
 * such as the summary writer's note that it could not check, so the card says it once for all.
 */
export function ceoSharedOutsideEffect(picks: ReadonlyArray<CeoPick>): string | null {
  const [first, ...rest] = picks;
  if (first === undefined || first.outsideEffect === null || rest.length === 0) return null;
  const shared = first.outsideEffect;
  return rest.every((pick) => pick.outsideEffect === shared) ? shared : null;
}

/**
 * The brief's loose ends, the ones nobody owns first and then the resources left running, which
 * usually cost money: those are the ones that slip. Otherwise in the writer's order.
 */
export function ceoLooseEndsFirst(
  looseEnds: ReadonlyArray<CeoLooseEnd>,
): ReadonlyArray<CeoLooseEnd> {
  const weight = (end: CeoLooseEnd) =>
    (end.coveredBy === null ? 2 : 0) + (end.kind === "resource" ? 1 : 0);
  return looseEnds.toSorted((a, b) => weight(b) - weight(a));
}

export type CeoKeyIntent =
  | { readonly kind: "act"; readonly action: CeoCardAction }
  | { readonly kind: "open" }
  | { readonly kind: "reply" }
  | { readonly kind: "mic" };

/** What a CEO mode key does to the current card; null when it has nothing to do there. */
export function ceoKeyIntent(
  command: KeybindingCommand,
  picks: ReadonlyArray<CeoPick>,
  allows: CeoCardAllows,
): CeoKeyIntent | null {
  const optionIndex = CEO_OPTION_KEYBINDING_COMMANDS.indexOf(command as CeoOptionKeybindingCommand);
  if (optionIndex !== -1) {
    const pick = picks[optionIndex];
    return pick === undefined ? null : { kind: "act", action: pick.action };
  }
  switch (command) {
    case "ceo.settle":
      return allows.settle ? { kind: "act", action: { kind: "settle" } } : null;
    case "ceo.snooze":
      return allows.snooze ? { kind: "act", action: { kind: "snooze" } } : null;
    case "ceo.skip":
      return { kind: "act", action: { kind: "skip" } };
    case "ceo.open":
      return { kind: "open" };
    case "ceo.reply":
      return allows.reply ? { kind: "reply" } : null;
    case "ceo.mic":
      return { kind: "mic" };
    default:
      return null;
  }
}

/** What labels and effects a factory card's options show, by kind and key; null keeps the server's. */
export type CeoFactoryOptionText = (
  card: CeoFactoryCard,
  key: string,
) => { readonly label: string; readonly outsideEffect: string | null } | null;

/** A factory card's options as numbered answers, in the card's terms. */
export function ceoFactoryPicks(
  card: CeoFactoryCard,
  text: CeoFactoryOptionText,
): ReadonlyArray<CeoPick> {
  return card.options.map((option, index) => {
    const shown = text(card, option.key);
    return {
      action: { kind: "option", index },
      label: shown?.label ?? option.label,
      recommended: option.key === card.recommended,
      message: null,
      outsideEffect: shown === null ? option.outsideEffect : shown.outsideEffect,
    };
  });
}

/** A card action on a factory card as the factory call it is; null for what the card doesn't take. */
export function ceoFactoryAction(
  card: CeoFactoryCard,
  action: CeoCardAction,
): CeoFactoryAction | null {
  switch (action.kind) {
    case "option": {
      const option = card.options[action.index];
      return option === undefined ? null : { kind: "option", key: option.key };
    }
    case "reply":
      return card.acceptsText ? { kind: "reply", text: action.text } : null;
    case "skip":
      return { kind: "skip" };
    default:
      return null;
  }
}

/** Whether an answer gives the thread work: a choice, a reply, or an option that sends a message. */
export function ceoAnswerStartsWork(card: CeoCard, action: CeoCardAction): boolean {
  switch (action.kind) {
    case "choice":
    case "reply":
      return true;
    case "option": {
      const option =
        card.brief.status === "ready" ? card.brief.brief.options[action.index] : undefined;
      return option !== undefined && sendsMessage(option);
    }
    default:
      return false;
  }
}

/** Cards answered from this window, for the line shown when nothing is left. */
export interface CeoSessionTally {
  readonly sent: number;
  readonly settled: number;
  readonly snoozed: number;
}

export const EMPTY_CEO_SESSION_TALLY: CeoSessionTally = { sent: 0, settled: 0, snoozed: 0 };

/**
 * Which count an answer adds to: an option counts as what it does, so one that only settles or
 * snoozes is not "sent". Skip, open and an option that only moves the card answer nothing.
 */
export function ceoTallyKey(card: CeoCard, action: CeoCardAction): keyof CeoSessionTally | null {
  switch (action.kind) {
    case "choice":
    case "reply":
      return "sent";
    case "option": {
      if (ceoAnswerStartsWork(card, action)) return "sent";
      const option =
        card.brief.status === "ready" ? card.brief.brief.options[action.index] : undefined;
      if (option?.after === "settle") return "settled";
      if (option?.after === "snooze") return "snoozed";
      return null;
    }
    case "settle":
      return "settled";
    case "snooze":
      return "snoozed";
    case "skip":
    case "refresh":
    case "open":
      return null;
  }
}

/**
 * Which count an action the voice took adds to. Its event names no kind, so this reads the
 * summary the server writes for the card it acted on: an option's label (", then snooze" when a
 * snooze was asked with it), "Settled", "Snoozed…", "Answered: …" or "Sent: …".
 */
export function ceoVoiceTallyKey(
  action: CeoVoiceAction,
  card: CeoCard | null,
): keyof CeoSessionTally | null {
  if (action.outcome !== "pending") return null;
  if (card !== null && card.brief.status === "ready") {
    const options = card.brief.brief.options;
    const picked = options.findIndex((option) => option.label === action.summary);
    if (picked !== -1) return ceoTallyKey(card, { kind: "option", index: picked });
    const snoozedAfter = options.findIndex(
      (option) => `${option.label}, then snooze` === action.summary,
    );
    if (snoozedAfter !== -1) {
      return ceoAnswerStartsWork(card, { kind: "option", index: snoozedAfter })
        ? "sent"
        : "snoozed";
    }
  }
  if (action.summary === "Settled" || action.summary === "Settling") return "settled";
  if (/^Snooz(?:ed|ing)/.test(action.summary)) return "snoozed";
  if (/^(?:Answered|Answering|Sent|Sending): /.test(action.summary)) return "sent";
  return null;
}
