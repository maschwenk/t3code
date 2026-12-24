import { type CeoVoiceAction, ceoVoiceReceipt } from "@t3tools/client-runtime/ceo-voice";
import {
  type CeoActResult,
  type CeoCard,
  type CeoCardAction,
  type CeoLine,
  type CeoLooseEnd,
  type CeoPendingAction,
  type CeoUndoResult,
  CEO_QUESTION_UNREAD_REASON,
} from "@t3tools/contracts/ceoMode";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  ArrowRightIcon,
  BellOffIcon,
  CheckIcon,
  ChevronDownIcon,
  MessagesSquareIcon,
  GlobeIcon,
  MessageSquareReplyIcon,
  PenLineIcon,
  SendIcon,
  Undo2Icon,
} from "lucide-react";
import {
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Textarea } from "../ui/textarea";
import {
  ceoAnswerStartsWork,
  ceoCardAllows,
  ceoCardKey,
  ceoCardPicks,
  ceoKeyIntent,
  ceoLooseEndsFirst,
  ceoSharedOutsideEffect,
  type CeoShown,
  ceoShownCard,
  ceoTallyKey,
  ceoVoicePendingAction,
  type CeoCardAllows,
  type CeoPick,
  type CeoSessionTally,
  NOTHING_SHOWN,
} from "./ceoCard.logic";
import { createCeoSessionTally, type CeoSessionTallyStore } from "./ceoSessionTally";

export type CeoActVia = "tap" | "key" | "typed";

export interface CeoWorkStarted {
  readonly threadId: ThreadId;
  readonly title: string;
  /** The card's element; by the time the answer is back it may show the next card. */
  readonly from: Element | null;
}

/** The server's answer to a card call, or why it could not be asked. */
export type CeoCallOutcome<A> =
  | { readonly kind: "answered"; readonly result: A }
  | { readonly kind: "failed"; readonly message: string };

/**
 * The card on screen (see `ceoShownCard`), shared by the card view and the thread beside it.
 * `follow` is the thread whose card voice is on, while voice is on.
 */
export function useCeoShownCard(line: CeoLine | null, follow: ThreadId | null = null) {
  const [shown, setShown] = useState<CeoShown>(NOTHING_SHOWN);
  const next = ceoShownCard(line, shown, follow);
  // Kept from earlier renders: React's pattern for information from previous renders.
  if (next.shown !== shown) setShown(next.shown);
  return {
    card: next.card,
    /** An undo is on its way: actions wait, so a key cannot land on a card about to be replaced. */
    returning: next.shown.returnTo !== null,
    /** The card was answered or skipped here, so the next one shows even if it stays in line. */
    markDone: (done: CeoCard) => setShown((previous) => ({ ...previous, done: ceoCardKey(done) })),
    /** Shows the undone action's card again once the line has taken the undo in. */
    returnTo: (threadId: ThreadId, actionId: string) =>
      setShown((previous) => ({ ...previous, returnTo: { threadId, actionId } })),
    cancelReturn: (actionId: string) =>
      setShown((previous) =>
        previous.returnTo?.actionId === actionId ? { ...previous, returnTo: null } : previous,
      ),
  };
}

export type CeoShownCard = ReturnType<typeof useCeoShownCard>;

export interface CeoCardViewProps {
  /** Null until the first line arrives. */
  readonly line: CeoLine | null;
  /** From `useCeoShownCard` over the same line. */
  readonly shown: CeoShownCard;
  readonly keybindings: ResolvedKeybindingsConfig;
  /** Whether this connection may run agents on the machine; answering a card does. */
  readonly canAct: boolean;
  readonly act: (
    card: CeoCard,
    action: CeoCardAction,
    via: CeoActVia,
  ) => Promise<CeoCallOutcome<CeoActResult>>;
  readonly undo: (actionId: string) => Promise<CeoCallOutcome<CeoUndoResult>>;
  readonly onOpenThread: (card: CeoCard) => void;
  /** An answer gave the thread work, so the fleet strip can fly the card up from where it was. */
  readonly onWorkStarted?: (started: CeoWorkStarted) => void;
  /** The machine took an answer, settle or snooze for the card, so its thread counts as visited. */
  readonly onAnswered: (card: CeoCard) => void;
  /** Called from each key press and click, so a later chime may play. */
  readonly onGesture: () => void;
  /**
   * The user acted on the card, or pressed a plain key on it: wakes a sleeping voice. Not called
   * when leaving for the thread, for the mic key, or for keys meant for a control off the card.
   */
  readonly onEngage?: (() => void) | undefined;
  /** Plays when a card arrives after the line was empty. */
  readonly chime: () => void;
  /** Space: the mic switch while voice is on. Unset, the key keeps its usual meaning. */
  readonly onMicToggle?: (() => void) | undefined;
  /**
   * What voice did, newest last. The voice can reword a result, so the newest is shown large as
   * what really happened, with its undo while the window is open.
   */
  readonly voiceActions?: ReadonlyArray<CeoVoiceAction> | undefined;
  /** Cards answered this session, shared with the voice so its actions count too. */
  readonly tally?: CeoSessionTallyStore | undefined;
}

// Keys meant for a dialog, menu or popup stay there.
const KEYS_OWNED_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [role="combobox"], [data-slot$="popup"]';
// Arrow keys move between the items of these. The card's own actions group has no arrow keys.
const ARROW_KEYS_OWNED_SELECTOR =
  '[role="group"]:not([data-ceo-card-actions]), [role="toolbar"], [role="radiogroup"], [role="tablist"], [role="slider"]';
// Letters there move between threads, not cards.
const SIDEBAR_SELECTOR = '[data-slot="sidebar"]';
const CARD_VIEW_SELECTOR = "[data-ceo-card-view]";
const PRESSABLE_SELECTOR = 'button, a[href], [role="button"]';
const SHORTCUT_CONTEXT = { context: { ceoModeOpen: true } };
/** A plain key wakes a sleeping voice; a lone modifier or a Cmd, Ctrl or Alt shortcut (switching apps) does not. */
function isWakeKey(event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  return event.key.length === 1 || event.key === "Enter" || event.key.startsWith("Arrow");
}
/**
 * Keys this soon after a character typed into a text field are still typing, even once the field
 * is gone: a card leaving mid-reply takes its reply box, and the rest of the sentence must not
 * act on the next card.
 */
export const CEO_TYPING_PAUSE_MS = 1_500;

interface KeyHint {
  readonly text: string;
  /** The key's name as `aria-keyshortcuts` spells it. */
  readonly aria: string;
}

function keyHint(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
): KeyHint | null {
  const label = shortcutLabelForCommand(keybindings, command, SHORTCUT_CONTEXT);
  if (label === null) return null;
  return label === "Right" ? { text: "→", aria: "ArrowRight" } : { text: label, aria: label };
}

const EVERYTHING_ALLOWED = { settle: true, snooze: true, reply: true } as const;

/**
 * The card side of CTO mode: the current card with its answers and fixed actions, undo toasts for
 * actions in their undo window (from any device), the latest note, and, with nothing left, how
 * many threads are working. Keys act on the current card unless focus is in something that takes
 * typing or owns the key.
 */
export function CeoCardView(props: CeoCardViewProps) {
  const { line, keybindings, canAct } = props;
  const card = props.shown.card;
  const currentKey = card === null ? null : ceoCardKey(card);
  const picks = card === null ? [] : ceoCardPicks(card);
  const allows = card === null ? EVERYTHING_ALLOWED : ceoCardAllows(card);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  // A draft belongs to its card: another card's reply box starts empty.
  const [reply, setReply] = useState<{
    readonly key: string;
    readonly text: string;
    readonly open: boolean;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<ReadonlySet<string>>(() => new Set());
  const [ownTally] = useState(createCeoSessionTally);
  const tallyStore = props.tally ?? ownTally;
  const tally = useSyncExternalStore(tallyStore.subscribe, tallyStore.getSnapshot);
  // Two presses can land before a render.
  const inFlight = useRef(false);
  const undoingNow = useRef(new Set<string>());
  // Threads whose card an undo here brings back, by undone action, so the return is no chime.
  const undoneHere = useRef(new Map<string, string>());
  const typedAt = useRef(Number.NEGATIVE_INFINITY);
  const cardElement = useRef<HTMLElement>(null);
  const gt = useGT();
  const busy = busyKey !== null && busyKey === currentKey;
  // While an undo is out, the card on screen may be about to change: nothing acts until it lands.
  const blocked = busy || undoing.size > 0 || props.shown.returning;
  const replyOpen = reply !== null && reply.open && reply.key === currentKey;
  const replyText = reply !== null && reply.key === currentKey ? reply.text : "";
  const voiceAction = props.voiceActions?.at(-1) ?? null;
  const voicePending = ceoVoicePendingAction(voiceAction, line);

  const run = async (target: CeoCard, action: CeoCardAction, via: CeoActVia) => {
    props.onGesture();
    props.onEngage?.();
    if (inFlight.current || undoingNow.current.size > 0 || !canAct) return;
    inFlight.current = true;
    setBusyKey(ceoCardKey(target));
    setNotice(null);
    const outcome = await props.act(target, action, via);
    inFlight.current = false;
    setBusyKey(null);
    if (outcome.kind === "failed") {
      setNotice(outcome.message);
      return;
    }
    const result = outcome.result;
    if (result.outcome === "stale") {
      setNotice(result.reason);
      return;
    }
    props.shown.markDone(target);
    if (action.kind === "reply") setReply(null);
    if (result.outcome === "pending") props.onAnswered(target);
    if (result.outcome === "pending" && ceoAnswerStartsWork(target, action)) {
      props.onWorkStarted?.({
        threadId: target.threadId,
        title: target.title,
        from: cardElement.current,
      });
    }
    const counts = ceoTallyKey(target, action);
    if (result.outcome === "pending" && counts !== null) tallyStore.count(result.actionId, counts);
  };

  const open = (target: CeoCard, via: CeoActVia) => {
    props.onGesture();
    // Only recorded, so the next-step model learns from it; the thread opens either way.
    if (canAct) void props.act(target, { kind: "open" }, via);
    props.onOpenThread(target);
  };

  const startReply = (target: CeoCard) => {
    props.onGesture();
    props.onEngage?.();
    if (!canAct) return;
    setNotice(null);
    const key = ceoCardKey(target);
    setReply((previous) =>
      previous?.key === key ? { ...previous, open: true } : { key, text: "", open: true },
    );
  };

  const closeReply = () => {
    setReply((previous) => (previous === null ? null : { ...previous, open: false }));
    // Back to the button that opened it, so the keyboard picks up where it was.
    cardElement.current?.querySelector<HTMLElement>('[data-ceo-action="ceo.reply"]')?.focus();
  };

  const sendReply = (target: CeoCard) => {
    const text = replyText.trim();
    if (text.length === 0) return;
    void run(target, { kind: "reply", text }, "typed");
  };

  const undo = async (pending: CeoPendingAction) => {
    props.onGesture();
    props.onEngage?.();
    if (!canAct || undoingNow.current.has(pending.actionId)) return;
    undoingNow.current.add(pending.actionId);
    setUndoing((previous) => new Set(previous).add(pending.actionId));
    undoneHere.current.set(pending.threadId, pending.actionId);
    // Before the call: the line that brings the card back can arrive ahead of its answer.
    props.shown.returnTo(pending.threadId, pending.actionId);
    const outcome = await props.undo(pending.actionId);
    undoingNow.current.delete(pending.actionId);
    setUndoing((previous) => {
      const next = new Set(previous);
      next.delete(pending.actionId);
      return next;
    });
    if (outcome.kind === "failed" || outcome.result.outcome === "too_late") {
      undoneHere.current.delete(pending.threadId);
      props.shown.cancelReturn(pending.actionId);
      setNotice(
        outcome.kind === "failed"
          ? outcome.message
          : gt`Too late to undo: ${{ summary: pending.summary }}`,
      );
      return;
    }
    tallyStore.undone(pending.actionId);
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing) return;
    // Read before `defaultPrevented`: the reply box handles its own Enter and Escape.
    if (isEditableFocused(event.target)) {
      if ((event.key === "Enter" && !event.shiftKey) || event.key === "Escape") {
        typedAt.current = Number.NEGATIVE_INFINITY;
      } else if (event.key.length === 1) {
        typedAt.current = Date.now();
      }
      return;
    }
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest(KEYS_OWNED_SELECTOR) ||
      target?.closest(SIDEBAR_SELECTOR) ||
      isCommandPaletteOpen() ||
      isModelPickerOpen()
    ) {
      return;
    }
    const now = Date.now();
    const stillTyping = now - typedAt.current < CEO_TYPING_PAUSE_MS;
    if (stillTyping && event.key.length === 1) typedAt.current = now;
    const command = resolveShortcutCommand(event, keybindings, SHORTCUT_CONTEXT);
    const ceoKey = command?.startsWith("ceo.") === true;
    // On the card or the page itself, not a control elsewhere such as the mode switch or the
    // thread pane, whose keys are its own.
    const onCard =
      target === null || target === document.body || target.closest(CARD_VIEW_SELECTOR) !== null;
    if (!stillTyping && (ceoKey || isWakeKey(event))) props.onGesture();
    // CTO mode's own keys wake the voice through what they do; Enter on a button does by pressing it.
    if (
      !stillTyping &&
      !ceoKey &&
      onCard &&
      isWakeKey(event) &&
      !(event.key === "Enter" && target?.closest(PRESSABLE_SELECTOR))
    ) {
      props.onEngage?.();
    }
    if (command === null || !ceoKey || stillTyping) return;
    if (command === "ceo.skip" && target?.closest(ARROW_KEYS_OWNED_SELECTOR)) return;
    // While voice is on, Space is the mic on the card, even on its buttons, which would otherwise
    // take it and act on the card. On a control elsewhere, Space presses that control.
    if (command === "ceo.mic") {
      if (props.onMicToggle === undefined || !onCard) return;
      event.preventDefault();
      if (!event.repeat) props.onMicToggle();
      return;
    }
    if (card === null) return;
    const intent = ceoKeyIntent(command, picks, allows);
    if (intent === null || (intent.kind !== "open" && !canAct)) return;
    event.preventDefault();
    if (event.repeat || blocked) return;
    switch (intent.kind) {
      case "act":
        void run(card, intent.action, "key");
        return;
      case "open":
        open(card, "key");
        return;
      case "reply":
        startReply(card);
        return;
      case "mic":
        return;
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the document keydown listener for CTO mode's keys while the card view is mounted
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);

  const cardCount = line === null ? null : line.cards.length;
  const previousCount = useRef<number | null>(null);
  const cardArrived = useEffectEvent(() => {
    // A card an undo here brought back is not news.
    if (line?.cards.some((arrived) => !undoneHere.current.has(arrived.threadId)) === true) {
      props.chime();
    }
  });
  const forgetTakenUndos = useEffectEvent(() => {
    for (const [threadId, actionId] of undoneHere.current) {
      if (line?.pending.some((pending) => pending.actionId === actionId) !== true) {
        undoneHere.current.delete(threadId);
      }
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the chime, an audio side effect, when a card arrives after the line was empty
  useEffect(() => {
    const previous = previousCount.current;
    previousCount.current = cardCount;
    if (previous === 0 && cardCount !== null && cardCount > 0) cardArrived();
    forgetTakenUndos();
  }, [cardCount]);

  return (
    // Its own focus area: when a focused control here goes away, such as an Undo toast, the app's
    // focus recovery stays on the card instead of moving into the thread's message box.
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-ceo-card-view
      onPointerDown={props.onGesture}
      {...workspaceAreaProps("ceo-card", 3)}
    >
      <div
        className="min-h-0 flex-1 overflow-y-auto outline-none"
        tabIndex={-1}
        data-workspace-focus-default
      >
        {line?.checking?.length ? (
          <p
            role="status"
            className="px-4 pt-3 text-sm text-muted-foreground"
          >{gt`Checking ${{ title: line.checking.join(", ") }}…`}</p>
        ) : null}
        {line === null ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">
            <T>Loading the line…</T>
          </p>
        ) : card === null ? (
          line.checking?.length ? (
            <p className="p-4">
              <T>I’ll bring the card back when it’s ready.</T>
            </p>
          ) : (
            <CeoEmptyLine working={line.working} tally={tally} />
          )
        ) : (
          <CeoCardPanel
            // A new card gets new buttons, so focus left on the last card's never acts on this one.
            key={currentKey}
            ref={cardElement}
            card={card}
            nextTitle={line.cards.find((other) => other !== card)?.title ?? null}
            picks={picks}
            allows={allows}
            keybindings={keybindings}
            disabled={blocked || !canAct}
            canAct={canAct}
            replyOpen={replyOpen}
            replyText={replyText}
            onReplyTextChange={(text) => {
              if (currentKey !== null) setReply({ key: currentKey, text, open: true });
            }}
            onRefresh={(question) =>
              void run(
                card,
                { kind: "refresh", ...(question ? { question } : {}) },
                question ? "typed" : "tap",
              )
            }
            onPick={(pick) => void run(card, pick.action, "tap")}
            onSettle={() => void run(card, { kind: "settle" }, "tap")}
            onSnooze={() => void run(card, { kind: "snooze" }, "tap")}
            onSkip={() => void run(card, { kind: "skip" }, "tap")}
            onOpen={() => open(card, "tap")}
            onReply={() => startReply(card)}
            onSendReply={() => sendReply(card)}
            onCloseReply={closeReply}
          />
        )}
      </div>
      {line === null ? null : (
        <div className="flex shrink-0 flex-col gap-2 px-4 pb-4">
          {voiceAction === null ? null : (
            <CeoVoiceActionBanner
              action={voiceAction}
              notes={line.notes}
              pending={voicePending}
              asOf={line.asOf}
              undoing={voicePending !== null && undoing.has(voicePending.actionId)}
              canUndo={canAct}
              onUndo={(pending) => void undo(pending)}
            />
          )}
          <CeoUndoToasts
            pending={
              voicePending === null
                ? line.pending
                : line.pending.filter((pending) => pending.actionId !== voicePending.actionId)
            }
            asOf={line.asOf}
            undoing={undoing}
            canUndo={canAct}
            onUndo={(pending) => void undo(pending)}
          />
          <CeoActivityLine notice={notice} line={line} />
        </div>
      )}
    </div>
  );
}

function CeoCardPanel({
  ref,
  ...props
}: {
  readonly ref: Ref<HTMLElement>;
  readonly card: CeoCard;
  readonly nextTitle: string | null;
  readonly picks: ReadonlyArray<CeoPick>;
  readonly allows: CeoCardAllows;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly disabled: boolean;
  readonly canAct: boolean;
  readonly replyOpen: boolean;
  readonly replyText: string;
  readonly onReplyTextChange: (text: string) => void;
  readonly onRefresh: (question?: string) => void;
  readonly onPick: (pick: CeoPick) => void;
  readonly onSettle: () => void;
  readonly onSnooze: () => void;
  readonly onSkip: () => void;
  readonly onOpen: () => void;
  readonly onReply: () => void;
  readonly onSendReply: () => void;
  readonly onCloseReply: () => void;
}) {
  const { card, keybindings, disabled, allows } = props;
  const gt = useGT();
  const pickIds = useId();
  const [ask, setAsk] = useState("");
  const sharedEffect = ceoSharedOutsideEffect(props.picks);
  const sharedEffectId = `${pickIds}-shared-effect`;
  // Keyed by card too, so the next card's messages start on one line.
  const [expandedMessages, setExpandedMessages] = useState<ReadonlySet<string>>(() => new Set());
  const toggleMessage = (key: string) =>
    setExpandedMessages((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const brief = card.brief.status === "ready" ? card.brief.brief : null;
  const question = card.question;
  const settleLabel =
    card.reason === "settled_too_early" ? gt`Leave settled` : gt({ context: "verb" })`Settle`;
  const openHint = keyHint(keybindings, "ceo.open");
  const fixedActions = [
    {
      command: "ceo.settle",
      label: settleLabel,
      icon: <CheckIcon />,
      onClick: props.onSettle,
      disabled: disabled || !allows.settle,
    },
    {
      command: "ceo.snooze",
      label: gt`Snooze to 8 AM`,
      icon: <BellOffIcon />,
      onClick: props.onSnooze,
      disabled: disabled || !allows.snooze,
    },
    {
      command: "ceo.skip",
      label: gt({ context: "verb, move a card to the back" })`Skip`,
      icon: <ArrowRightIcon />,
      onClick: props.onSkip,
      disabled,
    },
    {
      command: "ceo.reply",
      label: gt({ context: "verb" })`Reply`,
      icon: <MessageSquareReplyIcon />,
      onClick: props.onReply,
      disabled: disabled || !allows.reply,
    },
  ] as const;

  return (
    <section
      ref={ref}
      aria-label={gt`Current card`}
      aria-busy={disabled && props.canAct}
      className="flex min-w-0 flex-col gap-4 p-4 sm:py-7"
      data-ceo-card={card.threadId}
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <CeoReasonLabel card={card} />
          <span aria-hidden>·</span>
          {brief ? (
            <span>
              <T>Brief</T> · <RelativeTime timestamp={brief.writtenAt} />
            </span>
          ) : (
            <RelativeTime timestamp={card.since} />
          )}
          {card.skipped ? (
            <span>
              <T context="a card the user skipped earlier">skipped once</T>
            </span>
          ) : null}
          <Button
            className="ms-auto"
            size="xs"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() => props.onRefresh()}
          >
            <T>Refresh</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            aria-keyshortcuts={openHint?.aria}
            aria-haspopup="dialog"
            data-ceo-action="ceo.open"
            onClick={props.onOpen}
          >
            <MessagesSquareIcon />
            {gt`View thread`}
            {openHint === null ? null : <Kbd aria-hidden>{openHint.text}</Kbd>}
          </Button>
        </div>
        <h2 className="line-clamp-2 text-sm font-medium text-muted-foreground">{card.title}</h2>
      </div>
      <CeoBriefBody card={card} />
      {brief?.refreshId && brief.unverified.length ? (
        <div className="text-sm">
          {gt`Still unverified · ${{ facts: brief.unverified.join(" ") }}`}
          {allows.reply && (!question || question.answeredBy === "message") ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() =>
                props.onReplyTextChange(
                  gt`Please check and report back on the following. ${{ facts: brief.unverified.join(" ") }}`,
                )
              }
            >
              <T>Ask the thread to check</T>
            </Button>
          ) : null}
        </div>
      ) : null}

      {question !== null && brief === null ? (
        <blockquote className="text-lg leading-snug font-semibold whitespace-pre-wrap text-pretty">
          {question.text}
        </blockquote>
      ) : null}
      {card.questionUnread ? (
        // The server's refusal, word for word, so the hint and a refused action never disagree.
        <p className="text-xs text-muted-foreground">{CEO_QUESTION_UNREAD_REASON}</p>
      ) : question?.answeredBy === "thread" ? (
        <p className="text-xs text-muted-foreground">
          {question.kind === "approval" ? (
            <T>Approve or decline it in the thread.</T>
          ) : (
            <T>Answer it in the thread.</T>
          )}
        </p>
      ) : question?.answeredBy === "card" ? (
        <p className="text-xs text-muted-foreground">
          <T>It can be settled once its question has an answer.</T>
        </p>
      ) : null}

      {sharedEffect === null ? null : (
        <OutsideEffect id={sharedEffectId}>{sharedEffect}</OutsideEffect>
      )}
      {props.picks.length > 0 ? (
        <ol aria-label={gt`Answers`} className="m-0 flex list-none flex-col gap-2 p-0">
          {props.picks.map((pick, index) => {
            const command = `ceo.option.${index + 1}` as KeybindingCommand;
            const hint = index < 4 ? keyHint(keybindings, command) : null;
            const expandKey = `${ceoCardKey(card)}:${pick.action.kind}:${pick.action.index}`;
            const expanded = expandedMessages.has(expandKey);
            const explanation =
              pick.action.kind === "option"
                ? brief?.options[pick.action.index]?.explanation?.trim()
                : null;
            const detail = expanded ? pick.message : explanation || pick.message;
            // Said once above the answers when every one of them does the same.
            const effect = sharedEffect === null ? pick.outsideEffect : null;
            const effectId =
              sharedEffect === null
                ? `${pickIds}-${pick.action.kind}-${pick.action.index}-effect`
                : sharedEffectId;
            return (
              <li
                key={`${pick.action.kind}:${pick.action.index}`}
                className={cn(
                  "flex min-w-0 flex-col rounded-xl border bg-foreground/[0.025] transition-colors hover:border-primary/50 hover:bg-primary/5",
                  pick.recommended ? "border-primary/40" : "border-border",
                )}
              >
                <div className="flex min-w-0 items-start">
                  <Button
                    size="multiline"
                    variant="ghost"
                    className="min-w-0 flex-1 items-start justify-start"
                    disabled={disabled}
                    aria-keyshortcuts={hint?.aria}
                    aria-describedby={pick.outsideEffect === null ? undefined : effectId}
                    onClick={() => props.onPick(pick)}
                  >
                    {hint === null ? null : (
                      <Kbd aria-hidden variant="outline">
                        {hint.text}
                      </Kbd>
                    )}
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                      <span className="flex flex-wrap items-baseline gap-x-2 text-base font-semibold">
                        {pick.label}
                        {pick.recommended ? (
                          <span className="text-xs font-medium text-primary" aria-hidden>
                            <T>Recommended</T>
                          </span>
                        ) : null}
                      </span>
                      {!detail || detail === pick.label || detail === pick.outsideEffect ? null : (
                        <span
                          className={cn(
                            "text-sm font-normal text-muted-foreground",
                            expanded || explanation ? "whitespace-pre-wrap" : "truncate",
                          )}
                          data-ceo-option-message
                        >
                          {detail}
                        </span>
                      )}
                    </span>
                  </Button>
                  {pick.message === null ? null : (
                    <Button
                      size="icon-sm"
                      variant="ghost-muted"
                      className="me-2 mt-2"
                      aria-expanded={expanded}
                      aria-label={gt`Message for ${{ label: pick.label }}`}
                      onClick={() => toggleMessage(expandKey)}
                    >
                      <ChevronDownIcon
                        className={cn("transition-transform", expanded && "rotate-180")}
                      />
                    </Button>
                  )}
                </div>
                {/* Always in view: what the pick does in the user's name beyond the thread. */}
                {effect === null ? null : <OutsideEffect id={effectId}>{effect}</OutsideEffect>}
              </li>
            );
          })}
        </ol>
      ) : null}

      {!props.replyOpen ? (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (ask.trim() && !disabled) props.onRefresh(ask.trim());
          }}
        >
          <input
            className="min-w-0 flex-1 rounded-lg border border-border px-3 py-2 text-sm"
            placeholder={gt`Ask your assistant…`}
            aria-label={gt`Ask your assistant to check this card`}
            maxLength={2000}
            value={ask}
            onChange={(event) => setAsk(event.target.value)}
            disabled={disabled}
          />
          <Button type="submit" size="sm" disabled={disabled || !ask.trim()}>
            <T>Check</T>
          </Button>
        </form>
      ) : null}
      <div
        className="flex flex-wrap gap-1.5"
        role="group"
        aria-label={gt`Card actions`}
        data-ceo-card-actions
      >
        {fixedActions.map((action) => {
          const hint = keyHint(keybindings, action.command);
          return (
            <Button
              key={action.command}
              size="xs"
              variant="ghost-muted"
              disabled={action.disabled}
              aria-keyshortcuts={hint?.aria}
              aria-pressed={action.command === "ceo.reply" ? props.replyOpen : undefined}
              data-ceo-action={action.command}
              onClick={action.onClick}
            >
              {action.icon}
              {action.label}
              {hint === null ? null : <Kbd aria-hidden>{hint.text}</Kbd>}
            </Button>
          );
        })}
      </div>

      {props.replyOpen ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            props.onSendReply();
          }}
        >
          <Textarea
            autoFocus
            size="sm"
            aria-label={gt`Reply to ${{ title: card.title }}`}
            placeholder={
              question?.answeredBy === "message" ||
              (question?.answeredBy === "card" && question.acceptsTypedAnswer)
                ? gt`Type the answer to its question`
                : gt`Type a message for the thread`
            }
            value={props.replyText}
            disabled={disabled}
            onChange={(event) => props.onReplyTextChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                props.onCloseReply();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                props.onSendReply();
              }
            }}
          />
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="xs" variant="ghost-muted" onClick={props.onCloseReply}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              size="xs"
              disabled={disabled || props.replyText.trim().length === 0}
            >
              <SendIcon />
              <T context="verb">Send</T>
            </Button>
          </div>
        </form>
      ) : null}

      {!props.canAct ? (
        <p className="text-xs text-muted-foreground">
          <T>Only someone who can run agents on this machine can answer cards.</T>
        </p>
      ) : null}
      {props.nextTitle === null ? null : (
        <p className="truncate text-xs text-muted-foreground">
          <T>
            Up next: <Var>{props.nextTitle}</Var>
          </T>
        </p>
      )}
    </section>
  );
}

function CeoReasonLabel({ card }: { readonly card: CeoCard }) {
  const gt = useGT();
  switch (card.reason) {
    case "waiting":
      return (
        <span className="font-medium text-foreground/80">
          {card.question?.kind === "approval" ? gt`Needs your approval` : gt`Waiting on you`}
        </span>
      );
    case "finished":
      return <span>{gt({ context: "a thread whose run ended" })`Finished`}</span>;
    case "idle":
      return <span>{gt({ context: "a thread with nothing running" })`Idle`}</span>;
    case "settled_too_early":
      return <span className="font-medium text-foreground/80">{gt`Settled too early?`}</span>;
  }
}

/** What the brief says, or a quiet line while it is written or after it failed. */
function CeoBriefBody({ card }: { readonly card: CeoCard }) {
  const state = card.brief;
  switch (state.status) {
    case "queued":
      return (
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground" role="status">
          <PenLineIcon className="size-3.5 shrink-0" aria-hidden />
          <T>This card is next to be written.</T>
        </p>
      );
    case "writing":
      return (
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground" role="status">
          <PenLineIcon className="size-3.5 shrink-0" aria-hidden />
          <T>
            Writing this card, started <Var>{<RelativeTime timestamp={state.startedAt} />}</Var>.
          </T>
        </p>
      );
    case "failed":
      return (
        <p className="text-sm text-muted-foreground" role="status">
          <T>
            Could not write this card: <Var>{state.message}</Var>
          </T>
        </p>
      );
    case "ready": {
      const { brief } = state;
      const needs = brief.needs.trim().toLowerCase() === "nothing" ? null : brief.needs.trim();
      const question = brief.pendingQuestion?.trim() || card.question?.text.trim() || needs;
      const heading = question || brief.headline;
      const running = brief.looseEnds.filter((end) => end.kind === "resource");
      const other = brief.looseEnds.filter((end) => end.kind !== "resource");
      const context = needs && needs !== heading && needs !== brief.headline ? needs : null;
      return (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-xl leading-snug font-semibold tracking-tight text-pretty text-foreground sm:text-2xl">
            {heading}
          </p>
          {heading !== brief.headline.trim() ? (
            <p className="text-base leading-relaxed text-pretty text-foreground/80">
              {brief.headline}
            </p>
          ) : null}
          {running.map((end) => (
            <p key={end.what} className="text-sm text-warning-foreground">
              <Badge variant="warning" size="sm">
                <T>Costs money</T>
              </Badge>{" "}
              {end.what}
              {end.coveredBy ? ` · ${end.coveredBy}` : null}
            </p>
          ))}
          {!context && other.length === 0 ? null : (
            <details>
              <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">
                <T>More context</T>
              </summary>
              {context ? <p className="text-sm text-muted-foreground">{context}</p> : null}
              {other.length ? <CeoLooseEnds looseEnds={other} /> : null}
            </details>
          )}
          {brief.writer.kind === "summary" ? (
            <p className="text-xs text-muted-foreground">
              <T>A quick card from the run's summary; nothing was checked.</T>
            </p>
          ) : null}
        </div>
      );
    }
  }
}

/** What answers do outside the thread in the user's name, marked so it can't pass for thread work. */
function OutsideEffect(props: { readonly id: string; readonly children: ReactNode }) {
  return (
    <p
      id={props.id}
      className="flex min-w-0 items-start gap-2 px-3 pb-3 text-sm text-warning-foreground sm:px-4"
      data-ceo-outside-effect
    >
      <GlobeIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0 whitespace-pre-wrap">{props.children}</span>
    </p>
  );
}

/** What the thread leaves open, the ones nobody owns or that cost money first. */
function CeoLooseEnds(props: { readonly looseEnds: ReadonlyArray<CeoLooseEnd> }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-1.5">
      <h3 id={headingId} className="text-xs font-medium text-muted-foreground">
        <T>Loose ends</T>
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {ceoLooseEndsFirst(props.looseEnds).map((end) => (
          <li
            key={`${end.kind}:${end.what}`}
            className="flex min-w-0 flex-col gap-1 rounded-md border border-border px-2.5 py-1.5"
            data-ceo-loose-end={end.kind}
          >
            <p className="text-sm text-foreground text-pretty">{end.what}</p>
            <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {end.coveredBy === null ? null : (
                <span className="min-w-0">
                  <T>
                    Covered by <Var>{end.coveredBy}</Var>
                  </T>
                </span>
              )}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function CeoEmptyLine(props: { readonly working: number; readonly tally: CeoSessionTally }) {
  const gt = useGT();
  const { sent, settled, snoozed } = props.tally;
  const answered = sent + settled + snoozed;
  return (
    <div
      className="flex min-h-full flex-col items-center justify-center gap-2 p-8 text-center"
      role="status"
      data-ceo-empty-line
    >
      <p className="text-2xl font-medium tracking-tight text-foreground">
        {props.working === 0
          ? gt`Nothing needs you`
          : gt`${plural(
              { count: props.working },
              { "=1": "1 working", other: part`All ${{ count: props.working }} working` },
            )}`}
      </p>
      <p className="text-sm text-muted-foreground">
        {props.working === 0
          ? gt`No threads are working. A chime plays when one needs you.`
          : gt`A chime plays when one needs you.`}
      </p>
      {answered === 0 ? null : (
        <p className="text-xs text-muted-foreground">
          {gt`This session: ${plural(
            { count: answered },
            { "=1": "1 card", other: part`${{ count: answered }} cards` },
          )}, ${{ sent }} sent, ${{ settled }} settled, ${{ snoozed }} snoozed`}
        </p>
      )}
    </div>
  );
}

/**
 * What voice did last, large: the voice can reword a result, and this is what happened. Its
 * undo stays here while the window is open, in place of the matching toast.
 */
function CeoVoiceActionBanner(props: {
  readonly action: CeoVoiceAction;
  readonly notes: CeoLine["notes"];
  readonly pending: CeoPendingAction | null;
  readonly asOf: string;
  readonly undoing: boolean;
  readonly canUndo: boolean;
  readonly onUndo: (pending: CeoPendingAction) => void;
}) {
  const gt = useGT();
  const { action, pending } = props;
  const receipt = ceoVoiceReceipt(action, props.notes);
  const status = receipt?.kind ?? action.outcome;
  const done = status === "sent" || status === "done";
  const label = done
    ? gt`Voice did this`
    : status === "stale"
      ? gt`Voice: nothing changed`
      : status === "failed"
        ? gt`Voice: not sent`
        : status === "undone"
          ? gt`Undone`
          : pending !== null
            ? gt`Sending in a moment`
            : gt`Check thread for delivery`;
  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-lg border-2 px-3 py-2.5",
        done ? "border-primary/60 bg-popover" : "border-border bg-muted/40",
      )}
      data-ceo-voice-action={status}
      data-ceo-voice-action-id={action.actionId ?? undefined}
      aria-live="polite"
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-muted-foreground">{label}</p>
          <p className="text-base leading-snug text-foreground text-pretty">
            {receipt?.kind === "sent" ? receipt.text : action.summary}
          </p>
          <p className="truncate text-xs text-muted-foreground">{action.title}</p>
        </div>
        {pending === null ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={!props.canUndo || props.undoing}
            aria-label={gt`Undo: ${{ summary: pending.summary }}`}
            onClick={() => props.onUndo(pending)}
          >
            <Undo2Icon />
            <T context="verb">Undo</T>
          </Button>
        )}
      </div>
      {pending === null ? null : (
        <span
          key={pending.actionId}
          aria-hidden
          className="absolute inset-x-0 bottom-0 h-1 origin-left scale-x-0 bg-primary/70 transition-transform ease-linear starting:scale-x-100"
          style={{
            transitionDuration: `${Math.max(0, Date.parse(pending.commitsAt) - Date.parse(props.asOf))}ms`,
          }}
        />
      )}
    </div>
  );
}

function CeoUndoToasts(props: {
  readonly pending: CeoLine["pending"];
  readonly asOf: string;
  readonly undoing: ReadonlySet<string>;
  readonly canUndo: boolean;
  readonly onUndo: (pending: CeoPendingAction) => void;
}) {
  const gt = useGT();
  const asOfMs = Date.parse(props.asOf);
  // Always mounted, so screen readers announce each new toast.
  return (
    <div aria-live="polite">
      {props.pending.length === 0 ? null : (
        <ol
          aria-label={gt`Actions you can still undo`}
          className="m-0 flex list-none flex-col gap-2 p-0"
        >
          {props.pending.map((pending) => (
            <li
              key={pending.actionId}
              className="relative overflow-hidden rounded-lg border border-border bg-popover px-3 py-2 shadow-sm"
              data-ceo-undo-toast={pending.actionId}
            >
              <div className="flex min-w-0 items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-foreground">{pending.summary}</p>
                  <p className="truncate text-xs text-muted-foreground">{pending.title}</p>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!props.canUndo || props.undoing.has(pending.actionId)}
                  aria-label={gt`Undo: ${{ summary: pending.summary }}`}
                  onClick={() => props.onUndo(pending)}
                >
                  <Undo2Icon />
                  <T context="verb">Undo</T>
                </Button>
              </div>
              {/* Drains over what is left of the undo window, by the server's clock. */}
              <span
                aria-hidden
                className="absolute inset-x-0 bottom-0 h-0.5 origin-left scale-x-0 bg-primary/60 transition-transform ease-linear starting:scale-x-100"
                style={{
                  transitionDuration: `${Math.max(0, Date.parse(pending.commitsAt) - asOfMs)}ms`,
                }}
              />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * The newest of the line's notes, or what went wrong with the last action here, in a status
 * region that is always mounted so screen readers announce what appears in it.
 */
function CeoActivityLine(props: { readonly notice: string | null; readonly line: CeoLine }) {
  const latest = props.line.notes.at(-1) ?? null;
  return (
    <div role="status" className="min-w-0">
      {props.notice !== null ? (
        <p className="truncate text-xs text-muted-foreground">{props.notice}</p>
      ) : latest === null ? null : (
        <p
          className={cn(
            "min-w-0 truncate text-xs text-muted-foreground",
            latest.kind === "failed" && "text-destructive-foreground",
          )}
          data-ceo-note={latest.kind}
        >
          <RelativeTime timestamp={latest.at} /> <span aria-hidden>·</span> {latest.text}
        </p>
      )}
    </div>
  );
}
