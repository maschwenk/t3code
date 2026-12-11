import type {
  CeoActResult,
  CeoCard,
  CeoCardAction,
  CeoLine,
  CeoPendingAction,
  CeoUndoResult,
  KeybindingCommand,
  ResolvedKeybindingsConfig,
  ThreadId,
} from "@t3tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import {
  ArrowRightIcon,
  BellOffIcon,
  CheckIcon,
  ExternalLinkIcon,
  MessageSquareReplyIcon,
  PenLineIcon,
  SendIcon,
  Undo2Icon,
} from "lucide-react";
import { type Ref, useEffect, useEffectEvent, useRef, useState } from "react";

import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { cn } from "../../lib/utils";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Textarea } from "../ui/textarea";
import {
  ceoAnswerStartsWork,
  ceoCardKey,
  ceoCardPicks,
  ceoKeyIntent,
  type CeoShown,
  ceoShownCard,
  ceoTallyKey,
  type CeoPick,
  type CeoSessionTally,
  EMPTY_CEO_SESSION_TALLY,
  NOTHING_SHOWN,
} from "./ceoCard.logic";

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

/** The card on screen (see `ceoShownCard`), shared by the card view and the thread beside it. */
export function useCeoShownCard(line: CeoLine | null) {
  const [shown, setShown] = useState<CeoShown>(NOTHING_SHOWN);
  const next = ceoShownCard(line, shown);
  // Kept from earlier renders: React's pattern for information from previous renders.
  if (next.shown !== shown) setShown(next.shown);
  return {
    card: next.card,
    /** Shows the thread's card again once a newer line has it, as an undo does. */
    returnTo: (threadId: ThreadId) => {
      if (line !== null) setShown((previous) => ({ ...previous, returnTo: { threadId, line } }));
    },
    cancelReturn: () =>
      setShown((previous) =>
        previous.returnTo === null ? previous : { ...previous, returnTo: null },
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
  /** Called from each key press and click, so a later chime may play. */
  readonly onGesture: () => void;
  /** Plays when a card arrives after the line was empty. */
  readonly chime: () => void;
  /** Space, while voice mode is not built yet: unset, the key keeps its usual meaning. */
  readonly onMicToggle?: () => void;
}

// Keys meant for a dialog, menu or popup stay there.
const KEYS_OWNED_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [role="combobox"], [data-slot$="popup"]';
// Arrow keys move between the items of these.
const ARROW_KEYS_OWNED_SELECTOR =
  '[role="group"], [role="toolbar"], [role="radiogroup"], [role="tablist"], [role="slider"]';
// Space presses or toggles these.
const SPACE_OWNED_SELECTOR =
  'button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"], [role="radio"], [role="tab"], [role="option"], [role="menuitem"]';
const SHORTCUT_CONTEXT = { context: { ceoModeOpen: true } };

function keyHint(keybindings: ResolvedKeybindingsConfig, command: KeybindingCommand) {
  const label = shortcutLabelForCommand(keybindings, command, SHORTCUT_CONTEXT);
  return label === "Right" ? "→" : label;
}

/**
 * The card side of CEO mode: the current card with its answers and fixed actions, undo toasts for
 * actions in their undo window (from any device), the latest note, and, with nothing left, how
 * many threads are working. Keys act on the current card unless focus is in something that takes
 * typing or owns the key.
 */
export function CeoCardView(props: CeoCardViewProps) {
  const { line, keybindings, canAct } = props;
  const card = props.shown.card;
  const currentKey = card === null ? null : ceoCardKey(card);
  const picks = card === null ? [] : ceoCardPicks(card);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [replyKey, setReplyKey] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<ReadonlySet<string>>(() => new Set());
  const [tally, setTally] = useState<CeoSessionTally>(EMPTY_CEO_SESSION_TALLY);
  // Two presses can land before a render.
  const inFlight = useRef(false);
  const cardElement = useRef<HTMLElement>(null);
  // What each of this window's actions in its undo window would add to the tally.
  const tallyByAction = useRef(new Map<string, keyof CeoSessionTally>());
  const gt = useGT();
  const busy = busyKey !== null && busyKey === currentKey;
  const replyOpen = replyKey !== null && replyKey === currentKey;

  const run = async (target: CeoCard, action: CeoCardAction, via: CeoActVia) => {
    props.onGesture();
    if (inFlight.current || !canAct) return;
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
    if (action.kind === "reply") {
      setReplyText("");
      setReplyKey(null);
    }
    if (result.outcome === "pending" && ceoAnswerStartsWork(target, action)) {
      props.onWorkStarted?.({
        threadId: target.threadId,
        title: target.title,
        from: cardElement.current,
      });
    }
    const counts = ceoTallyKey(action);
    if (result.outcome === "pending" && counts !== null) {
      tallyByAction.current.set(result.actionId, counts);
      setTally((previous) => ({ ...previous, [counts]: previous[counts] + 1 }));
    }
  };

  const open = (target: CeoCard, via: CeoActVia) => {
    props.onGesture();
    // Only recorded, so the next-step model learns from it; the thread opens either way.
    if (canAct) void props.act(target, { kind: "open" }, via);
    props.onOpenThread(target);
  };

  const startReply = (target: CeoCard) => {
    props.onGesture();
    setNotice(null);
    setReplyKey(ceoCardKey(target));
  };

  const sendReply = (target: CeoCard) => {
    const text = replyText.trim();
    if (text.length === 0) return;
    void run(target, { kind: "reply", text }, "typed");
  };

  const undo = async (pending: CeoPendingAction) => {
    props.onGesture();
    setUndoing((previous) => new Set(previous).add(pending.actionId));
    // Before the call: the line that brings the card back can arrive ahead of its answer.
    props.shown.returnTo(pending.threadId);
    const outcome = await props.undo(pending.actionId);
    setUndoing((previous) => {
      const next = new Set(previous);
      next.delete(pending.actionId);
      return next;
    });
    if (outcome.kind === "failed") {
      props.shown.cancelReturn();
      setNotice(outcome.message);
      return;
    }
    if (outcome.result.outcome === "too_late") {
      props.shown.cancelReturn();
      setNotice(gt`Too late to undo: ${{ summary: pending.summary }}`);
      return;
    }
    const counted = tallyByAction.current.get(pending.actionId);
    tallyByAction.current.delete(pending.actionId);
    if (counted !== undefined) {
      setTally((previous) => ({ ...previous, [counted]: Math.max(0, previous[counted] - 1) }));
    }
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    const target = event.target instanceof Element ? event.target : null;
    if (isEditableFocused(event.target) || target?.closest(KEYS_OWNED_SELECTOR)) return;
    const command = resolveShortcutCommand(event, keybindings, SHORTCUT_CONTEXT);
    if (command === null || !command.startsWith("ceo.")) return;
    if (command === "ceo.skip" && target?.closest(ARROW_KEYS_OWNED_SELECTOR)) return;
    if (command === "ceo.mic") {
      if (props.onMicToggle === undefined || target?.closest(SPACE_OWNED_SELECTOR)) return;
      event.preventDefault();
      if (!event.repeat) props.onMicToggle();
      return;
    }
    if (card === null) return;
    const intent = ceoKeyIntent(command, picks);
    if (intent === null) return;
    event.preventDefault();
    if (event.repeat || busy) return;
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the document keydown listener for CEO mode's keys while the card view is mounted
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, []);

  const cardCount = line === null ? null : line.cards.length;
  const previousCount = useRef<number | null>(null);
  const cardArrived = useEffectEvent(() => props.chime());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the chime, an audio side effect, when a card arrives after the line was empty
  useEffect(() => {
    const previous = previousCount.current;
    previousCount.current = cardCount;
    if (previous === 0 && cardCount !== null && cardCount > 0) cardArrived();
  }, [cardCount]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-ceo-card-view>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {line === null ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">
            <T>Loading the line…</T>
          </p>
        ) : card === null ? (
          <CeoEmptyLine working={line.working} tally={tally} />
        ) : (
          <CeoCardPanel
            ref={cardElement}
            card={card}
            nextTitle={line.cards.find((other) => other !== card)?.title ?? null}
            picks={picks}
            keybindings={keybindings}
            disabled={busy || !canAct}
            canAct={canAct}
            replyOpen={replyOpen}
            replyText={replyText}
            onReplyTextChange={setReplyText}
            onPick={(pick) => void run(card, pick.action, "tap")}
            onSettle={() => void run(card, { kind: "settle" }, "tap")}
            onSnooze={() => void run(card, { kind: "snooze" }, "tap")}
            onSkip={() => void run(card, { kind: "skip" }, "tap")}
            onOpen={() => open(card, "tap")}
            onReply={() => startReply(card)}
            onSendReply={() => sendReply(card)}
            onCloseReply={() => setReplyKey(null)}
          />
        )}
      </div>
      {line === null ? null : (
        <div className="flex shrink-0 flex-col gap-2 px-4 pb-4">
          <CeoUndoToasts
            pending={line.pending}
            asOf={line.asOf}
            undoing={undoing}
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
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly disabled: boolean;
  readonly canAct: boolean;
  readonly replyOpen: boolean;
  readonly replyText: string;
  readonly onReplyTextChange: (text: string) => void;
  readonly onPick: (pick: CeoPick) => void;
  readonly onSettle: () => void;
  readonly onSnooze: () => void;
  readonly onSkip: () => void;
  readonly onOpen: () => void;
  readonly onReply: () => void;
  readonly onSendReply: () => void;
  readonly onCloseReply: () => void;
}) {
  const { card, keybindings, disabled } = props;
  const gt = useGT();
  const brief = card.brief.status === "ready" ? card.brief.brief : null;
  const question = card.question;
  const settleLabel =
    card.reason === "settled_too_early" ? gt`Leave settled` : gt({ context: "verb" })`Settle`;
  const fixedActions = [
    {
      command: "ceo.settle",
      label: settleLabel,
      icon: <CheckIcon />,
      onClick: props.onSettle,
      disabled,
    },
    {
      command: "ceo.snooze",
      label: gt`Snooze to 8 AM`,
      icon: <BellOffIcon />,
      onClick: props.onSnooze,
      disabled,
    },
    {
      command: "ceo.skip",
      label: gt({ context: "verb, move a card to the back" })`Skip`,
      icon: <ArrowRightIcon />,
      onClick: props.onSkip,
      disabled,
    },
    {
      command: "ceo.open",
      label: gt`Open thread`,
      icon: <ExternalLinkIcon />,
      onClick: props.onOpen,
      disabled: false,
    },
    {
      command: "ceo.reply",
      label: gt({ context: "verb" })`Reply`,
      icon: <MessageSquareReplyIcon />,
      onClick: props.onReply,
      disabled,
    },
  ] as const;

  return (
    <section
      ref={ref}
      aria-label={gt`Current card`}
      aria-busy={disabled && props.canAct}
      className="flex min-w-0 flex-col gap-4 p-4"
      data-ceo-card={card.threadId}
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className="min-w-0 truncate text-xs text-muted-foreground">
          <CeoReasonLabel card={card} /> <span aria-hidden>·</span>{" "}
          <RelativeTime timestamp={card.since} />
          {card.skipped ? (
            <>
              {" "}
              <span aria-hidden>·</span>{" "}
              <span>
                <T context="a card the user skipped earlier">skipped once</T>
              </span>
            </>
          ) : null}
        </p>
        <h2 className="line-clamp-2 text-sm font-medium text-foreground">{card.title}</h2>
      </div>

      <CeoBriefBody card={card} />

      {question !== null && (brief === null || brief.pendingQuestion === null) ? (
        <blockquote className="border-l-2 border-border ps-3 text-sm text-foreground/80 whitespace-pre-wrap">
          {question.text}
        </blockquote>
      ) : null}
      {question?.answeredBy === "thread" ? (
        <p className="text-xs text-muted-foreground">
          {question.kind === "approval" ? (
            <T>Approve or decline it in the thread.</T>
          ) : (
            <T>Answer it in the thread.</T>
          )}
        </p>
      ) : null}

      {props.picks.length > 0 ? (
        <ol aria-label={gt`Answers`} className="m-0 flex list-none flex-col gap-1.5 p-0">
          {props.picks.map((pick, index) => {
            const command = `ceo.option.${index + 1}` as KeybindingCommand;
            const hint = index < 4 ? keyHint(keybindings, command) : null;
            return (
              <li key={`${pick.action.kind}:${pick.action.index}`}>
                <Button
                  size="multiline"
                  variant={pick.recommended ? "default" : "outline"}
                  className="w-full justify-start"
                  disabled={disabled}
                  aria-keyshortcuts={hint ?? undefined}
                  onClick={() => props.onPick(pick)}
                >
                  {hint === null ? null : (
                    <Kbd aria-hidden variant="outline">
                      {hint}
                    </Kbd>
                  )}
                  <span className="min-w-0 flex-1 text-left">{pick.label}</span>
                </Button>
              </li>
            );
          })}
        </ol>
      ) : null}

      <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt`Card actions`}>
        {fixedActions.map((action) => {
          const hint = keyHint(keybindings, action.command);
          return (
            <Button
              key={action.command}
              size="xs"
              variant="outline"
              disabled={action.disabled}
              aria-keyshortcuts={hint ?? undefined}
              aria-pressed={action.command === "ceo.reply" ? props.replyOpen : undefined}
              onClick={action.onClick}
            >
              {action.icon}
              {action.label}
              {hint === null ? null : <Kbd aria-hidden>{hint}</Kbd>}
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
      const needsNothing = brief.needs.trim().toLowerCase() === "nothing";
      return (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-base leading-snug text-foreground text-pretty">{brief.headline}</p>
          {needsNothing ? (
            <p className="text-sm text-muted-foreground">
              <T>Needs nothing from you.</T>
            </p>
          ) : (
            <p className="text-sm text-foreground/80 text-pretty">
              <T>
                Needs: <Var>{brief.needs}</Var>
              </T>
            </p>
          )}
          {brief.pendingQuestion === null ||
          brief.pendingQuestion.trim() === brief.headline.trim() ? null : (
            <blockquote className="border-l-2 border-border ps-3 text-sm text-foreground/80 whitespace-pre-wrap">
              {brief.pendingQuestion}
            </blockquote>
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

function CeoUndoToasts(props: {
  readonly pending: CeoLine["pending"];
  readonly asOf: string;
  readonly undoing: ReadonlySet<string>;
  readonly onUndo: (pending: CeoPendingAction) => void;
}) {
  const gt = useGT();
  if (props.pending.length === 0) return null;
  const asOfMs = Date.parse(props.asOf);
  return (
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
              disabled={props.undoing.has(pending.actionId)}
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
  );
}

/** The newest of the line's notes, or what went wrong with the last action here. */
function CeoActivityLine(props: { readonly notice: string | null; readonly line: CeoLine }) {
  const latest = props.line.notes.at(-1) ?? null;
  if (props.notice !== null) {
    return (
      <p className="truncate text-xs text-muted-foreground" role="status">
        {props.notice}
      </p>
    );
  }
  if (latest === null) return null;
  return (
    <p
      className={cn(
        "min-w-0 truncate text-xs text-muted-foreground",
        latest.kind === "failed" && "text-destructive-foreground",
      )}
      role="status"
      data-ceo-note={latest.kind}
    >
      <RelativeTime timestamp={latest.at} /> <span aria-hidden>·</span> {latest.text}
    </p>
  );
}
