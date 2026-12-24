import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import {
  hasLocationContext,
  locationContextRecord,
  type MeasuredLocation,
} from "@t3tools/shared/locationContext";

// Matches the server's rule: text after a command would become its arguments.
const SLASH_COMMAND = /^\s*\/[^\s/]+(?:\s|$)/u;
// Room for the location's own text, so it never pushes a message past the send limit.
const LOCATION_TEXT_ALLOWANCE = 2_000;

export function takesNewThreadLocation(text: string): boolean {
  return !SLASH_COMMAND.test(text) && !hasLocationContext(text);
}

export function withNewThreadLocation<
  Message extends {
    readonly messageId: string;
    readonly text: string;
    readonly context?: OrchestrationMessageContext;
  },
>(
  message: Message,
  input: { readonly location: MeasuredLocation; readonly label: string; readonly sentAt: number },
): Message {
  const records = message.context?.records ?? [];
  if (
    !takesNewThreadLocation(message.text) ||
    records.length >= COMPOSER_CONTEXT_MAX_RECORDS ||
    message.text.length + LOCATION_TEXT_ALLOWANCE > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
  ) {
    return message;
  }
  const record = locationContextRecord({ ...input, id: message.messageId });
  const reference = formatComposerContextReference(record);
  return {
    ...message,
    text: message.text.length > 0 ? `${message.text}\n\n${reference}` : reference,
    context: { ...message.context, version: 1, records: [...records, record] },
  };
}
