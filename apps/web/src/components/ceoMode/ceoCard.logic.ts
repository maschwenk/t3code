import {
  CEO_OPTION_KEYBINDING_COMMANDS,
  type CeoCard,
  type CeoCardAction,
  type CeoLine,
  type CeoOptionKeybindingCommand,
  type KeybindingCommand,
  type ThreadId,
} from "@t3tools/contracts";

/** A skip, or a new state of the thread, makes a different card. */
export const ceoCardKey = (card: CeoCard) => `${card.threadId}:${card.briefKey}:${card.skipped}`;

/** Which card is on screen, kept from render to render. */
export interface CeoShown {
  readonly key: string | null;
  /** After an undo: that thread's card, if the line it was pressed on is replaced by one with it. */
  readonly returnTo: { readonly threadId: ThreadId; readonly line: CeoLine } | null;
}

export const NOTHING_SHOWN: CeoShown = { key: null, returnTo: null };

/**
 * The card to show. The line puts new cards in front, so the card on screen stays while it is in
 * the line: one arriving mid-read never takes its place, or the keys meant for it. After it is
 * answered, skipped or gone, the front card shows. An undone card comes back once the line does.
 * Returns `shown` itself when nothing changed.
 */
export function ceoShownCard(
  line: CeoLine | null,
  shown: CeoShown,
): { readonly card: CeoCard | null; readonly shown: CeoShown } {
  const cards = line?.cards ?? [];
  const { returnTo } = shown;
  const back =
    returnTo === null ? undefined : cards.find((card) => card.threadId === returnTo.threadId);
  const kept =
    shown.key === null ? undefined : cards.find((card) => ceoCardKey(card) === shown.key);
  const card = back ?? kept ?? cards[0] ?? null;
  const stillReturning = returnTo !== null && back === undefined && line === returnTo.line;
  const key = card === null ? shown.key : ceoCardKey(card);
  if (key === shown.key && (returnTo === null || stillReturning)) return { card, shown };
  return { card, shown: { key, returnTo: stillReturning ? returnTo : null } };
}

/** One numbered answer on a card. */
export interface CeoPick {
  readonly action: Extract<CeoCardAction, { readonly kind: "option" | "choice" }>;
  readonly label: string;
  readonly recommended: boolean;
}

/**
 * The card's numbered answers. A waiting question with fixed choices is answered with those
 * choices directly, as a lock-screen quick reply does; otherwise they are the brief's options,
 * once it is written. An approval, or a question only the thread can answer, gets none: nothing
 * sent from the card would reach it.
 */
export function ceoCardPicks(card: CeoCard): ReadonlyArray<CeoPick> {
  if (card.question?.answeredBy === "thread") return [];
  const choices = card.question?.choices ?? [];
  if (choices.length > 0) {
    return choices.map((choice, index) => ({
      action: { kind: "choice", index },
      label: choice.label,
      recommended: false,
    }));
  }
  if (card.brief.status !== "ready") return [];
  const { options, recommended } = card.brief.brief;
  return options.map((option, index) => ({
    action: { kind: "option", index },
    label: option.label,
    recommended: recommended === index,
  }));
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
): CeoKeyIntent | null {
  const optionIndex = CEO_OPTION_KEYBINDING_COMMANDS.indexOf(command as CeoOptionKeybindingCommand);
  if (optionIndex !== -1) {
    const pick = picks[optionIndex];
    return pick === undefined ? null : { kind: "act", action: pick.action };
  }
  switch (command) {
    case "ceo.settle":
      return { kind: "act", action: { kind: "settle" } };
    case "ceo.snooze":
      return { kind: "act", action: { kind: "snooze" } };
    case "ceo.skip":
      return { kind: "act", action: { kind: "skip" } };
    case "ceo.open":
      return { kind: "open" };
    case "ceo.reply":
      return { kind: "reply" };
    case "ceo.mic":
      return { kind: "mic" };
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
      return (option?.messageToThread?.trim() ?? "") !== "";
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

/** Which count an answer adds to; skip and open answer nothing. */
export function ceoTallyKey(action: CeoCardAction): keyof CeoSessionTally | null {
  switch (action.kind) {
    case "option":
    case "choice":
    case "reply":
      return "sent";
    case "settle":
      return "settled";
    case "snooze":
      return "snoozed";
    case "skip":
    case "open":
      return null;
  }
}
