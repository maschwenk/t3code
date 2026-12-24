import {
  CommandId,
  MessageId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  DirectPushQuickReplies,
  DirectPushQuickReplyButton,
  DirectPushQuickReplyRequest,
} from "@t3tools/contracts/directPush";
import type { NextStepPill } from "@t3tools/contracts/nextSteps";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { latestRanRun } from "../orchestration-v2/NextStepPills.ts";

/** iOS lists more than this many actions as a scrolling sheet; three replies leave room for the fixed ones. */
const MAX_PILL_BUTTONS = 3;
const MAX_CHOICE_BUTTONS = 4;
const MAX_BUTTON_TITLE_LENGTH = 48;

function buttonTitle(value: string): string {
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length <= MAX_BUTTON_TITLE_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_BUTTON_TITLE_LENGTH - 1).trimEnd()}…`;
}

const REPLY_FIELD = { button: "Send", placeholder: "Message the agent" } as const;

/** Buttons for a finished run: its pills, then Settle, Snooze, and a reply field. */
export function completionQuickReplies(input: {
  readonly key: string;
  readonly runId: RunId;
  readonly pills: ReadonlyArray<NextStepPill>;
}): DirectPushQuickReplies {
  const buttons: Array<DirectPushQuickReplyButton> = input.pills
    .slice(0, MAX_PILL_BUTTONS)
    .map((pill, index) => ({ id: `pill.${index}`, title: buttonTitle(pill.label) }));
  buttons.push(
    { id: "settle", title: "Settle" },
    { id: "snooze", title: "Snooze until tomorrow" },
    { id: "reply", title: "Reply…", textInput: REPLY_FIELD },
  );
  return { key: input.key, runId: input.runId, buttons };
}

/**
 * Buttons that answer a pending question: one per option, plus a reply field when it takes a typed
 * answer. Only a lone single-choice question fits on a notification; anything else opens the app.
 */
export function questionQuickReplies(input: {
  readonly key: string;
  readonly requestId: RuntimeRequestId;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}): DirectPushQuickReplies | undefined {
  const [question, ...others] = input.questions;
  if (question === undefined || others.length > 0 || question.multiSelect === true) {
    return undefined;
  }
  if (question.options.length > MAX_CHOICE_BUTTONS) return undefined;
  const buttons: Array<DirectPushQuickReplyButton> = question.options.map((option, index) => ({
    id: `choice.${index}`,
    title: buttonTitle(option.label),
  }));
  if (question.allowCustomAnswer !== false) {
    buttons.push({
      id: "answer",
      title: buttons.length === 0 ? "Answer…" : "Other…",
      textInput: { button: "Send", placeholder: "Type your answer" },
    });
  }
  if (buttons.length === 0) return undefined;
  return { key: input.key, requestId: input.requestId, questionId: question.id, buttons };
}

/**
 * When "Snooze until tomorrow" wakes the thread: the user's own tomorrow preset, else 9 AM, in
 * the zone of `now`. Matches the pill row's Snooze in the apps.
 */
export function snoozeUntilTomorrow(
  presets: ReadonlyArray<SnoozePresetSetting>,
  now: DateTime.Zoned,
): string {
  const preset = presets.find(
    (candidate) => candidate.kind === "at" && candidate.day === "tomorrow",
  );
  const time = preset?.kind === "at" ? preset.time : "09:00";
  const wake = DateTime.setParts(DateTime.add(now, { days: 1 }), {
    hour: Number(time.slice(0, 2)),
    minute: Number(time.slice(3)),
    second: 0,
    millisecond: 0,
  });
  return DateTime.formatIso(wake);
}

const ENDED_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

type RunSummary = Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "startedAt">;

/** What a tap needs to know about the thread now. Each button reads only its own part. */
export interface QuickReplyThreadView {
  /** The thread's newest runs, for buttons that answer a finished run. */
  readonly runs?: ReadonlyArray<RunSummary>;
  /** The question's state, for buttons that answer a question; absent when it is gone. */
  readonly question?:
    | {
        readonly pending: boolean;
        readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
      }
    | undefined;
  /** The tapped pill, while the run it follows is still current. */
  readonly pill?: NextStepPill | undefined;
  readonly snoozedUntil?: string;
}

/**
 * The command a tapped button stands for, or null when the thread moved on since the alert: a
 * newer run, an answered question, a pill that is gone. One command id per alert, so a retried tap
 * replays the first one's receipt instead of sending twice.
 */
export function quickReplyCommand(
  request: DirectPushQuickReplyRequest,
  view: QuickReplyThreadView,
): OrchestrationV2Command | null {
  const { threadId, action } = request;
  const commandId = CommandId.make(`quick-reply:${request.key}`);
  const message = (text: string): OrchestrationV2Command => ({
    type: "message.dispatch",
    commandId,
    messageId: MessageId.make(commandId),
    threadId,
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "mobile",
  });

  if (action.kind === "choice" || action.kind === "answer") {
    if (view.question?.pending !== true) return null;
    const [question, ...others] = view.question.questions;
    if (question === undefined || others.length > 0 || question.id !== action.questionId) {
      return null;
    }
    let answer: string;
    if (action.kind === "choice") {
      const option = question.options[action.index];
      if (option === undefined || question.multiSelect === true) return null;
      // What the app sends for this option: its own value, else its label.
      answer = option.value ?? option.label.trim();
    } else {
      if (question.allowCustomAnswer === false) return null;
      answer = action.text;
    }
    return {
      type: "runtime-request.respond",
      commandId,
      threadId,
      requestId: action.requestId,
      answers: { [question.id]: answer },
    };
  }

  const runs = view.runs ?? [];
  const ended = latestRanRun(runs);
  if (ended?.id !== action.runId || !ENDED_RUN_STATUSES.has(ended.status)) return null;
  switch (action.kind) {
    case "settle": {
      // A message promoted to Steer leaves a newer run that never started; settle checks that one.
      const latest = runs.reduce<RunSummary | undefined>(
        (found, run) => (found === undefined || run.ordinal > found.ordinal ? run : found),
        undefined,
      );
      return latest === undefined
        ? null
        : { type: "thread.settle", commandId, threadId, expectedLatestRunId: latest.id };
    }
    case "snooze":
      return view.snoozedUntil === undefined
        ? null
        : { type: "thread.snooze", commandId, threadId, snoozedUntil: view.snoozedUntil };
    case "pill":
      return view.pill === undefined ? null : message(view.pill.message);
    case "reply":
      return message(action.text);
  }
}

export class DirectPushQuickReplyReadError extends Schema.TaggedError<DirectPushQuickReplyReadError>()(
  "DirectPushQuickReplyReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the thread a quick reply answers.";
  }
}

/** What an alert is about, as far as its buttons care. */
export interface QuickReplySubject {
  readonly state: RelayAgentActivityState;
  /** The run a completion alert reports. */
  readonly runId?: RunId | undefined;
  /** The question a waiting-for-input alert reports. */
  readonly requestId?: RuntimeRequestId | undefined;
}

/**
 * Supplies the quick-reply buttons for a direct push alert. Separate from DirectPush so its pill
 * and projection reads stay out of the APNs sender.
 */
export class DirectPushQuickReplySource extends Context.Service<
  DirectPushQuickReplySource,
  {
    /** Starts what an alert's buttons need as soon as the alert is certain, before its hold ends. */
    readonly prepare: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
    /** The buttons for an alert, or none. Waits a few seconds at most and never fails. */
    readonly forAlert: (
      subject: QuickReplySubject,
    ) => Effect.Effect<DirectPushQuickReplies | undefined>;
    /**
     * The command a tapped button stands for, read against the thread as it is now. Null when the
     * thread moved on since the alert, so the tap does nothing.
     */
    readonly commandFor: (
      request: DirectPushQuickReplyRequest,
    ) => Effect.Effect<OrchestrationV2Command | null, DirectPushQuickReplyReadError>;
  }
>()("t3/push/quickReplies/DirectPushQuickReplySource") {}
