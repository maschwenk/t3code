import {
  type CeoBriefOption,
  type CeoCardAction,
  type CeoPendingQuestion,
  CEO_QUESTION_UNREAD_REASON,
} from "@t3tools/contracts/ceoMode";
import {
  CommandId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { DirectPushQuickReplyAction } from "@t3tools/contracts/directPush";
import type { NextStepPill } from "@t3tools/contracts/nextSteps";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";

import { isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";
import { latestRanRun } from "../orchestration-v2/NextStepPills.ts";
import type { NextStepOutcome } from "../persistence/NextStepOffers.ts";
import { quickReplyCommand, type QuickReplyThreadView } from "../push/quickReplies.ts";

/** What the card showed when the user acted. */
export interface CeoCardContext {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  /** The question or approval the thread waits on, once CTO mode has read it. */
  readonly question: CeoPendingQuestion | null;
  /** The thread waits on a question or approval CTO mode has not read, or cannot read. */
  readonly questionUnread: boolean;
  readonly options: ReadonlyArray<CeoBriefOption>;
  /** The thread is already settled, by an agent or an auto-settle rule, maybe too early. */
  readonly settled: boolean;
}

/**
 * One command of an action. A quick-reply step is mapped by `quickReplyCommand` against the
 * thread as it is at commit time, so a card the thread moved past sends nothing. The snooze after
 * a sent message cannot go through it: the message's own run is then the newest. Neither can a
 * snooze while the thread waits on its question, since the run asking it has not ended.
 */
export type CeoStep =
  | {
      readonly kind: "quickReply";
      readonly action: DirectPushQuickReplyAction;
      /** The message must still answer this same pending request after the undo window. */
      readonly requestId?: RuntimeRequestId;
      /** For a snooze: when it wakes; null wakes at 8 AM tomorrow. */
      readonly snoozeUntil?: string | null;
    }
  | { readonly kind: "snoozeAfterSend"; readonly snoozeUntil: string | null }
  | {
      readonly kind: "snoozeWaiting";
      readonly runId: RunId;
      readonly requestId: RuntimeRequestId;
      readonly snoozeUntil: string | null;
    };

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

const SIGN_OUT_REFUSAL = "CTO mode never signs a provider out. Send that from the thread.";
const APPROVAL_REFUSAL = "Approvals are answered in the thread. Open it to approve or deny.";
const IN_THREAD_REFUSAL = "This question can only be answered in the thread. Open it to answer.";
const CHOICES_ONLY_REFUSAL =
  "This question takes one of its choices. Pick one, or open the thread.";
const UNANSWERED_SETTLE_REFUSAL =
  "It is waiting on your answer and can't be settled until it has one. Answer or snooze it.";

/** The step that delivers `text`: the answer to the open question, or a message; else why not. */
function deliver(card: CeoCardContext, text: string): CeoStep | string {
  const question = card.question;
  if (question === null || question.answeredBy === "message") {
    return card.runId === null
      ? "The thread has no run to reply to."
      : {
          kind: "quickReply",
          action: { kind: "reply", runId: card.runId, text },
          ...(question ? { requestId: question.requestId } : {}),
        };
  }
  if (question.answeredBy === "thread") return IN_THREAD_REFUSAL;
  if (!question.acceptsTypedAnswer || question.questionId === null) return CHOICES_ONLY_REFUSAL;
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

/**
 * What a card action does. Skip and open change nothing in the thread; the rest commit after the
 * undo window as quick-reply commands, and what the thread could never take is refused at once.
 * An option that settles after its message leaves the settle to the agent, since a running thread
 * cannot be settled.
 */
export function planCeoAction(
  action: Exclude<CeoCardAction, { kind: "refresh" }>,
  card: CeoCardContext,
): CeoActionPlan {
  if (action.kind === "skip") return { kind: "skip" };
  if (action.kind === "open") return { kind: "open" };
  if (card.questionUnread) return refused(CEO_QUESTION_UNREAD_REASON);
  const question = card.question;
  if (question?.kind === "approval") return refused(APPROVAL_REFUSAL);
  const offered = optionPills(card.options);
  // Leaving a settled thread settled sends nothing; CTO mode only stops asking about it.
  const settledPlan = (summary: string, outcome: NextStepOutcome): CeoActionPlan => {
    if (question !== null && question.answeredBy !== "message") {
      return refused(UNANSWERED_SETTLE_REFUSAL);
    }
    if (card.runId === null && !card.settled)
      return refused("The thread has no run to settle after.");
    return {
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
  };
  const snoozePlan = (
    summary: string,
    until: string | null,
    outcome: NextStepOutcome,
  ): CeoActionPlan => {
    if (card.runId === null) return refused("The thread has no run to snooze after.");
    const step: CeoStep =
      question === null
        ? {
            kind: "quickReply",
            action: { kind: "snooze", runId: card.runId },
            snoozeUntil: until,
          }
        : {
            kind: "snoozeWaiting",
            runId: card.runId,
            requestId: question.requestId,
            snoozeUntil: until,
          };
    return {
      kind: "commit",
      steps: [step],
      summary,
      offered,
      outcome,
      backOfLine: false,
      confirmsSettle: false,
    };
  };

  switch (action.kind) {
    case "settle":
      return settledPlan("Settled", { kind: "settled" });
    case "snooze":
      return snoozePlan(
        action.until === undefined ? "Snoozed until 8 AM" : "Snoozed",
        action.until ?? null,
        { kind: "snoozed" },
      );
    case "choice": {
      const choice = question?.choices[action.index];
      if (
        question === null ||
        question.answeredBy !== "card" ||
        question.questionId === null ||
        choice === undefined
      ) {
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
      if (typeof step === "string") return refused(step);
      const verb =
        step.kind === "quickReply" && step.action.kind === "answer" ? "Answered" : "Sent";
      return {
        kind: "commit",
        steps:
          action.snoozeAfter === undefined
            ? [step]
            : [step, { kind: "snoozeAfterSend", snoozeUntil: action.snoozeAfter.until ?? null }],
        summary: `${verb}: ${clipped(action.text)}${action.snoozeAfter === undefined ? "" : ", then snooze"}`,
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
      // A snooze asked for with the pick replaces the option's own time, but never turns a settle
      // into a snooze.
      const askedSnooze = action.snoozeAfter !== undefined && option.after !== "settle";
      const snoozes = option.after === "snooze" || askedSnooze;
      const snoozeUntil = askedSnooze ? (action.snoozeAfter?.until ?? null) : option.snoozeUntil;
      const summary =
        askedSnooze && option.after !== "snooze" ? `${option.label}, then snooze` : option.label;
      if (message === "") {
        if (option.after === "settle") return settledPlan(option.label, outcome);
        if (snoozes) return snoozePlan(summary, snoozeUntil, outcome);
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
      if (typeof step === "string") return refused(step);
      return {
        kind: "commit",
        steps: snoozes ? [step, { kind: "snoozeAfterSend", snoozeUntil }] : [step],
        summary,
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
  const snooze = (): OrchestrationV2Command => ({
    type: "thread.snooze",
    commandId: CommandId.make(`ceo:${input.key}`),
    threadId: input.threadId,
    snoozedUntil: input.snoozeUntil,
  });
  if (step.kind === "snoozeAfterSend") return snooze();
  if (step.kind === "snoozeWaiting") {
    const stillAsking =
      input.view.question?.pending === true &&
      latestRanRun(input.view.runs ?? [])?.id === step.runId;
    return stillAsking ? snooze() : null;
  }
  let view = input.view;
  if (step.requestId !== undefined) {
    if (!view.question?.pending) return null;
    // A queued message hasn't answered the request. A newer run that started still invalidates it.
    view = { ...view, runs: (view.runs ?? []).filter((run) => run.status !== "queued") };
  }
  return quickReplyCommand(
    { threadId: input.threadId, key: `ceo:${input.key}`, action: step.action },
    step.action.kind === "snooze" ? { ...view, snoozedUntil: input.snoozeUntil } : view,
  );
}
