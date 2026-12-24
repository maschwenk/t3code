import type { NextStepPill } from "@t3tools/contracts/nextSteps";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { NextStepsInput } from "@t3tools/provider-core/server/textGeneration";

import { lastFinishedReply } from "./CompletionNotificationTriage.ts";

/** Runs back to look for the user's earlier messages, which scheduled check-ins can push apart. */
export const EARLIER_RUNS = 6;
const EARLIER_USER_MESSAGES = 3;
const MAX_PILLS = 4;
const MAX_LABEL_LENGTH = 48;
const MAX_MESSAGE_LENGTH = 600;

export type NextStepsMessage = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "runId" | "role" | "text" | "streaming" | "createdBy" | "scheduledTaskId"
>;

export type NextStepsSubject = Omit<
  NextStepsInput,
  "cwd" | "modelSelection" | "examples" | "profile"
>;

/** How a run ended, or null while it is still going or when it never ran. */
export function nextStepsOutcome(
  run: Pick<OrchestrationV2Run, "status" | "startedAt">,
): NextStepsInput["outcome"] | null {
  switch (run.status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
      // A queued message promoted to steer leaves a cancelled run that never started.
      return run.startedAt === null ? null : "stopped";
    default:
      return null;
  }
}

export function nextStepsRequestOrigin(
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "scheduledTaskId">,
): NextStepsInput["requestOrigin"] {
  if (message.scheduledTaskId != null) return "scheduled";
  return message.createdBy === "user" ? "user" : "automated";
}

const typedByUser = (message: NextStepsMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId == null &&
  message.text.trim() !== "";

/**
 * What the pill model reads about a run that ended: its request and the user's messages during
 * it, the final reply, and the user's few earlier messages. Null when there is nothing to answer.
 * `earlierRunIds` are newest first.
 */
export function nextStepsSubject(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "userMessageId">;
  readonly title: string;
  readonly messages: ReadonlyArray<NextStepsMessage>;
  readonly earlierRunIds: ReadonlyArray<RunId>;
  readonly error: string | null;
}): NextStepsSubject | null {
  const { run } = input;
  const outcome = nextStepsOutcome(run);
  if (outcome === null) return null;
  const start = input.messages.find((message) => message.id === run.userMessageId);
  if (start === undefined) return null;
  const reply = lastFinishedReply(input.messages, run.id) ?? null;
  if (outcome === "completed" && reply === null) return null;
  const steering = input.messages
    .filter(
      (message) => message.runId === run.id && message.id !== start.id && typedByUser(message),
    )
    .map((message) => message.text.trim());
  const earlierRequests = input.earlierRunIds
    .flatMap((runId) =>
      input.messages
        .filter((message) => message.runId === runId && typedByUser(message))
        .map((message) => message.text.trim())
        .toReversed(),
    )
    .slice(0, EARLIER_USER_MESSAGES);
  return {
    title: input.title,
    requestOrigin: nextStepsRequestOrigin(start),
    request: start.text.trim() === "" ? "(attachments only)" : start.text.trim(),
    steering,
    outcome,
    reply,
    error: input.error,
    earlierRequests,
  };
}

const FILLER_LABEL =
  /^(continue|go ahead|proceed|ok(ay)?|sounds good|looks good|lgtm|thanks?|thank you|tell me more|got it|settle|snooze|archive)\b[.!]*$/i;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function shortLabel(label: string): string {
  if (label.length <= MAX_LABEL_LENGTH) return label;
  const cut = label.slice(0, MAX_LABEL_LENGTH);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The model's pills as the composer shows them: trimmed, deduplicated, and no filler. */
export function cleanNextStepPills(
  pills: ReadonlyArray<NextStepPill>,
): ReadonlyArray<NextStepPill> {
  const seen = new Set<string>();
  const cleaned: Array<NextStepPill> = [];
  for (const pill of pills) {
    const label = shortLabel(oneLine(pill.label));
    const message = pill.message.trim();
    if (label === "" || message === "" || message.length > MAX_MESSAGE_LENGTH) continue;
    if (FILLER_LABEL.test(label)) continue;
    const key = label.toLowerCase();
    if (seen.has(key) || seen.has(message.toLowerCase())) continue;
    seen.add(key);
    seen.add(message.toLowerCase());
    cleaned.push({ label, message, detail: oneLine(pill.detail) });
    if (cleaned.length === MAX_PILLS) break;
  }
  return cleaned;
}
