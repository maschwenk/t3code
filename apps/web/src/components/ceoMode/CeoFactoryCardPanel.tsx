import {
  type CeoFactoryCard,
  type CeoFactoryCardKind,
  ceoCardOpens,
  type FactoryTaskKind,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  ArrowRightIcon,
  ExternalLinkIcon,
  MessageSquareReplyIcon,
  MessagesSquareIcon,
} from "lucide-react";
import type { Ref } from "react";

import { isWebUrl } from "../../browser/webUrl";
import type { MarkdownExtensions } from "../../markdown/wordsHast";
import ChatMarkdown from "../ChatMarkdown";
import { RelativeTime } from "../RelativeTime";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { CeoPickList, CeoReplyForm, keyHint } from "./CeoCardParts";
import {
  type CeoFactoryOptionText,
  type CeoPick,
  ceoCardKey,
  ceoFactoryHeading,
} from "./ceoCard.logic";

/** A model writes the body: its links, images and HTML stay text, so viewing it loads nothing. */
const ASK_BODY_MARKDOWN: MarkdownExtensions = { inert: true };

/**
 * The fixed options' labels and what each does, in the user's language. A decision's options are
 * the lead's own words and do nothing outside T3, so they stay as sent.
 */
export function useCeoFactoryOptionText(): CeoFactoryOptionText {
  const gt = useGT();
  return (card, key) => {
    switch (`${card.kind}.${key}`) {
      case "split_approval.start":
        return {
          label: gt({ context: "start the agent factory's workers" })`Start`,
          outsideEffect: gt`Starts workers on these tasks. The lead merges each approved pull request and checks it after merge.`,
        };
      case "split_approval.start_full_stop":
        return {
          label: gt`Start as full stop`,
          outsideEffect: gt`Starts workers on these tasks. Each approved pull request comes back here before it merges.`,
        };
      case "split_approval.redo":
        return {
          label: gt`Ask the lead to redo the split`,
          outsideEffect: gt`Cancels these tasks and has the lead split the document again.`,
        };
      case "split_approval.cancel":
        return {
          label: gt({ context: "cancel an agent factory project" })`Cancel`,
          outsideEffect: gt`Cancels the project. No workers start.`,
        };
      case "merge.merge":
        return {
          label: gt({ context: "merge a pull request" })`Merge`,
          outsideEffect: gt`The lead merges the pull request, then checks it after merge.`,
        };
      case "merge.hold":
        return {
          label: gt({ context: "keep a pull request unmerged for now" })`Hold`,
          outsideEffect: gt`Leaves the pull request open. Bring the card back from the factory board.`,
        };
      case "failed_proof.retry":
        return {
          label: gt`Retry the proof`,
          outsideEffect: gt`Runs the after-merge check again.`,
        };
      case "failed_proof.revert":
        return {
          label: gt({ context: "undo a merged change" })`Revert`,
          outsideEffect: gt`The lead opens a pull request that reverts the change.`,
        };
      case "failed_proof.investigate":
        return {
          label: gt`Let the lead investigate`,
          outsideEffect: gt`The lead looks into why the check failed.`,
        };
      case "failed_proof.stop":
        return {
          label: gt({ context: "give up on an agent factory task" })`Stop`,
          outsideEffect: gt`Marks the task failed. Nothing more runs for it.`,
        };
      case "approval.approve":
        return {
          label: gt({ context: "approve an action" })`Approve`,
          outsideEffect: gt`Lets the agent do what this card names, in your name.`,
        };
      case "approval.deny":
        return {
          label: gt({ context: "refuse an action" })`Deny`,
          outsideEffect: gt`Tells the agent no.`,
        };
      default:
        return null;
    }
  };
}

function FactoryKindLabel(props: { readonly kind: CeoFactoryCardKind }) {
  const gt = useGT();
  const label = {
    split_approval: gt`Approve the plan`,
    decision: gt({ context: "a question the user decides" })`Decision`,
    approval: gt`Needs your approval`,
    failed_proof: gt`After-merge check failed`,
    merge: gt`Ready to merge`,
  }[props.kind];
  return <span className="font-medium text-foreground/80">{label}</span>;
}

function TaskKindBadge(props: { readonly kind: FactoryTaskKind }) {
  const gt = useGT();
  const label = {
    bug_fix: gt`Bug fix`,
    feature: gt({ context: "a kind of task" })`Feature`,
    perf: gt({ context: "a kind of task" })`Performance`,
    refactor: gt({ context: "a kind of task" })`Refactor`,
    other: gt({ context: "a kind of task" })`Other`,
  }[props.kind];
  return (
    <Badge variant="outline" size="sm">
      {label}
    </Badge>
  );
}

/**
 * An agent-factory ask as a card: where it comes from, the ask in large type, its context (a
 * split's proposed tasks), then its options with what each does. It takes a skip, and a typed
 * answer when the card allows one; there is no thread to settle or snooze.
 */
export function CeoFactoryCardPanel({
  ref,
  ...props
}: {
  readonly ref: Ref<HTMLElement>;
  readonly card: CeoFactoryCard;
  readonly nextTitle: string | null;
  readonly picks: ReadonlyArray<CeoPick>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly disabled: boolean;
  readonly canAct: boolean;
  readonly replyOpen: boolean;
  readonly replyText: string;
  readonly onReplyTextChange: (text: string) => void;
  readonly onPick: (pick: CeoPick) => void;
  readonly onSkip: () => void;
  readonly onOpen: () => void;
  readonly onReply: () => void;
  readonly onSendReply: () => void;
  readonly onCloseReply: () => void;
}) {
  const { card, keybindings, disabled } = props;
  const gt = useGT();
  const openHint = keyHint(keybindings, "ceo.open");
  const skipHint = keyHint(keybindings, "ceo.skip");
  const replyHint = keyHint(keybindings, "ceo.reply");
  const split = card.kind === "split_approval";
  const replyLabel = split ? gt`Redo with notes` : gt`Answer in your words`;

  return (
    <section
      ref={ref}
      aria-label={gt`Current card`}
      aria-busy={disabled && props.canAct}
      className="flex min-w-0 flex-col gap-4 p-4 sm:py-7"
      data-ceo-factory-card={card.askId}
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="info" size="sm">
            <T>Agent factory</T>
          </Badge>
          <FactoryKindLabel kind={card.kind} />
          <span aria-hidden>·</span>
          <RelativeTime timestamp={card.since} />
          {card.skipped ? (
            <span>
              <T context="a card the user skipped earlier">skipped once</T>
            </span>
          ) : null}
          {ceoCardOpens(card) ? (
            <Button
              className="ms-auto"
              size="sm"
              variant="outline"
              aria-keyshortcuts={openHint?.aria}
              aria-haspopup="dialog"
              data-ceo-action="ceo.open"
              onClick={props.onOpen}
            >
              <MessagesSquareIcon />
              {gt`View lead`}
              {openHint === null ? null : <Kbd aria-hidden>{openHint.text}</Kbd>}
            </Button>
          ) : null}
        </div>
        <h2 className="line-clamp-2 text-sm font-medium text-muted-foreground">
          {ceoFactoryHeading(card)}
        </h2>
      </div>

      <p className="text-xl leading-snug font-semibold tracking-tight text-pretty text-foreground sm:text-2xl">
        {card.title}
      </p>
      {card.body.trim() === "" ? null : (
        <ChatMarkdown
          text={card.body}
          cwd={undefined}
          isStreaming={false}
          parseRawHtml={false}
          extensions={ASK_BODY_MARKDOWN}
          className="text-base text-foreground/80"
        />
      )}
      {split ? (
        <ol
          aria-label={gt`Proposed tasks`}
          className="m-0 flex list-none flex-col divide-y rounded-xl border p-0"
        >
          {card.tasks.map((task, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- the lead may give two tasks one title; the split's order is their identity
            <li key={index} className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 truncate font-medium">{task.title}</span>
              <TaskKindBadge kind={task.kind} />
              {task.complexity === "complex" ? (
                <Badge variant="warning" size="sm">
                  <T context="a hard task">Complex</T>
                </Badge>
              ) : null}
              <span className="font-mono text-xs text-muted-foreground">
                {task.model ?? gt`no model set`}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {card.pullRequestUrl === null || !isWebUrl(card.pullRequestUrl) ? null : (
        <a
          className="inline-flex w-fit items-center gap-1.5 text-sm text-primary underline-offset-2 hover:underline"
          href={card.pullRequestUrl}
          target="_blank"
          rel="noreferrer"
        >
          <ExternalLinkIcon className="size-3.5" aria-hidden />
          <T>Open the pull request</T>
        </a>
      )}

      <CeoPickList
        cardKey={ceoCardKey(card)}
        picks={props.picks}
        keybindings={keybindings}
        disabled={disabled}
        onPick={props.onPick}
      />

      <div
        className="flex flex-wrap gap-1.5"
        role="group"
        aria-label={gt`Card actions`}
        data-ceo-card-actions
      >
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={disabled}
          aria-keyshortcuts={skipHint?.aria}
          data-ceo-action="ceo.skip"
          onClick={props.onSkip}
        >
          <ArrowRightIcon />
          {gt({ context: "verb, move a card to the back" })`Skip`}
          {skipHint === null ? null : <Kbd aria-hidden>{skipHint.text}</Kbd>}
        </Button>
        {card.acceptsText ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={disabled}
            aria-keyshortcuts={replyHint?.aria}
            aria-pressed={props.replyOpen}
            data-ceo-action="ceo.reply"
            onClick={props.onReply}
          >
            <MessageSquareReplyIcon />
            {replyLabel}
            {replyHint === null ? null : <Kbd aria-hidden>{replyHint.text}</Kbd>}
          </Button>
        ) : null}
      </div>

      {props.replyOpen ? (
        <CeoReplyForm
          label={replyLabel}
          placeholder={
            split
              ? gt`What should the lead change in the split?`
              : gt`Type your answer for the lead`
          }
          text={props.replyText}
          disabled={disabled}
          onTextChange={props.onReplyTextChange}
          onSend={props.onSendReply}
          onClose={props.onCloseReply}
        />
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
