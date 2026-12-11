import {
  type CeoBriefOption,
  type CeoCardAction,
  type CeoPendingQuestion,
  CommandId,
  type DirectPushQuickReplyAction,
  type NextStepPill,
  type OrchestrationV2Command,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";

import { isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";
import type { NextStepOutcome } from "../persistence/NextStepOffers.ts";
import { quickReplyCommand, type QuickReplyThreadView } from "../push/quickReplies.ts";

/** What the card showed when the user acted. */
export interface CeoCardContext {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly question: CeoPendingQuestion | null;
  readonly options: ReadonlyArray<CeoBriefOption>;
  /** The thread is already settled, by an agent or an auto-settle rule, maybe too early. */
  readonly settled: boolean;
}

/**
 * One command of an action. A quick-reply step is mapped by `quickReplyCommand` against the
 * thread as it is at commit time, so a card the thread moved past sends nothing. The snooze after
 * a sent message cannot go through it: the message's own run is then the newest.
 */
export type CeoStep =
  | {
      readonly kind: "quickReply";
      readonly action: DirectPushQuickReplyAction;
      /** For a snooze: when it wakes; null wakes at 8 AM tomorrow. */
      readonly snoozeUntil?: string | null;
    }
  | { readonly kind: "snoozeAfterSend"; readonly snoozeUntil: string | null };

export type CeoActionPlan =
  | {
      readonly kind: "commit";
      readonly steps: ReadonlyArray<CeoStep>;
      /** A few words for the undo toast and the voice. */
      readonly summary: string;
      readonly offered: ReadonlyArray<NextStepPill>;
      readonly outcome: NextStepOutcome;
      /** Nothing changes in the thread, so it goes to the back of the line like a skip. */
      readonly backOfLine: boolean;
      /** The user left a settled thread settled. */
      readonly confirmsSettle: boolean;
    }
  | { readonly kind: "skip" }
  | { readonly kind: "open" }
  | { readonly kind: "refused"; readonly reason: string };

const SUMMARY_TEXT_LENGTH = 60;

function clipped(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= SUMMARY_TEXT_LENGTH
    ? flat
    : `${flat.slice(0, SUMMARY_TEXT_LENGTH - 1).trimEnd()}…`;
}

const optionPills = (options: ReadonlyArray<CeoBriefOption>): ReadonlyArray<NextStepPill> =>
  options.map((option) => ({
    label: option.label,
    message: option.messageToThread ?? "",
    detail: option.after,
  }));

const choicePills = (question: CeoPendingQuestion): ReadonlyArray<NextStepPill> =>
  question.choices.map((choice) => ({ label: choice.label, message: choice.label, detail: "" }));

const refused = (reason: string): CeoActionPlan => ({ kind: "refused", reason });

const SIGN_OUT_REFUSAL = "CEO mode never signs a provider out. Send that from the thread.";

/** The step that delivers `text`: it answers the open question when it can, else it is sent. */
function deliver(card: CeoCardContext, text: string): CeoStep | null {
  const question = card.question;
  if (question !== null && question.acceptsTypedAnswer && question.questionId !== null) {
    return {
      kind: "quickReply",
      action: {
        kind: "answer",
        requestId: question.requestId,
        questionId: question.questionId,
        text,
      },
    };
  }
  return card.runId === null
    ? null
    : { kind: "quickReply", action: { kind: "reply", runId: card.runId, text } };
}

/**
 * What a card action does. Skip and open change nothing in the thread; everything else commits
 * after the undo window as quick-reply commands. A picked option's `after: "settle"` after a message
 * is left to the agent, whose message asks it to settle: a running thread cannot be settled.
 */
export function planCeoAction(action: CeoCardAction, card: CeoCardContext): CeoActionPlan {
  const offered = optionPills(card.options);
  // Leaving a settled thread settled sends nothing; CEO mode only stops asking about it.
  const settledPlan = (summary: string, outcome: NextStepOutcome): CeoActionPlan =>
    card.runId === null && !card.settled
      ? refused("The thread has no run to settle after.")
      : {
          kind: "commit",
          steps:
            card.settled || card.runId === null
              ? []
              : [{ kind: "quickReply", action: { kind: "settle", runId: card.runId } }],
          summary,
          offered,
          outcome,
          backOfLine: false,
          confirmsSettle: true,
        };
  const snoozePlan = (
    summary: string,
    until: string | null,
    outcome: NextStepOutcome,
  ): CeoActionPlan =>
    card.runId === null
      ? refused("The thread has no run to snooze after.")
      : {
          kind: "commit",
          steps: [
            {
              kind: "quickReply",
              action: { kind: "snooze", runId: card.runId },
              snoozeUntil: until,
            },
          ],
          summary,
          offered,
          outcome,
          backOfLine: false,
          confirmsSettle: false,
        };

  switch (action.kind) {
    case "skip":
      return { kind: "skip" };
    case "open":
      return { kind: "open" };
    case "settle":
      return settledPlan("Settled", { kind: "settled" });
    case "snooze":
      return snoozePlan(
        action.until === undefined ? "Snoozed until 8 AM" : "Snoozed",
        action.until ?? null,
        { kind: "snoozed" },
      );
    case "choice": {
      const question = card.question;
      const choice = question?.choices[action.index];
      if (question === null || question.questionId === null || choice === undefined) {
        return refused("That choice is not on this card.");
      }
      return {
        kind: "commit",
        steps: [
          {
            kind: "quickReply",
            action: {
              kind: "choice",
              requestId: question.requestId,
              questionId: question.questionId,
              index: action.index,
            },
          },
        ],
        summary: `Answered: ${clipped(choice.label)}`,
        offered: choicePills(question),
        outcome: { kind: "pill", pillIndex: action.index, text: choice.label, editRatio: 0 },
        backOfLine: false,
        confirmsSettle: false,
      };
    }
    case "reply": {
      if (isProviderSignOutPrompt({ text: action.text, attachments: [] })) {
        return refused(SIGN_OUT_REFUSAL);
      }
      const step = deliver(card, action.text);
      if (step === null) return refused("The thread has no run to reply to.");
      return {
        kind: "commit",
        steps: [step],
        summary: `${step.kind === "quickReply" && step.action.kind === "answer" ? "Answered" : "Sent"}: ${clipped(action.text)}`,
        offered,
        outcome: { kind: "typed", text: action.text },
        backOfLine: false,
        confirmsSettle: false,
      };
    }
    case "option": {
      const option = card.options[action.index];
      if (option === undefined) return refused("The card has no such option.");
      const message = option.messageToThread?.trim() ?? "";
      const outcome: NextStepOutcome = {
        kind: "pill",
        pillIndex: action.index,
        text: message === "" ? option.label : message,
        editRatio: 0,
      };
      if (message === "") {
        if (option.after === "settle") return settledPlan(option.label, outcome);
        if (option.after === "snooze") return snoozePlan(option.label, option.snoozeUntil, outcome);
        return {
          kind: "commit",
          steps: [],
          summary: option.label,
          offered,
          outcome,
          backOfLine: true,
          confirmsSettle: false,
        };
      }
      if (isProviderSignOutPrompt({ text: message, attachments: [] })) {
        return refused(SIGN_OUT_REFUSAL);
      }
      const step = deliver(card, message);
      if (step === null) return refused("The thread has no run to send to.");
      return {
        kind: "commit",
        steps:
          option.after === "snooze"
            ? [step, { kind: "snoozeAfterSend", snoozeUntil: option.snoozeUntil }]
            : [step],
        summary: option.label,
        offered,
        outcome,
        backOfLine: false,
        confirmsSettle: false,
      };
    }
  }
}

/**
 * The command for one step against the thread as it is now, or null when the thread moved past
 * the card: a newer run, an answered question. Command ids derive from `key`, so a retried commit
 * replays the first one's receipt.
 */
export function ceoStepCommand(
  step: CeoStep,
  input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly view: QuickReplyThreadView;
    readonly snoozeUntil: string;
  },
): OrchestrationV2Command | null {
  if (step.kind === "snoozeAfterSend") {
    return {
      type: "thread.snooze",
      commandId: CommandId.make(`ceo:${input.key}`),
      threadId: input.threadId,
      snoozedUntil: input.snoozeUntil,
    };
  }
  return quickReplyCommand(
    { threadId: input.threadId, key: `ceo:${input.key}`, action: step.action },
    step.action.kind === "snooze" ? { ...input.view, snoozedUntil: input.snoozeUntil } : input.view,
  );
}
