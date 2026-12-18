import {
  type CeoAnyCard,
  type CeoCard,
  type CeoCardAction,
  type CeoFactoryAction,
  type CeoFactoryCard,
  type CeoSnoozeAfter,
  CEO_QUESTION_UNREAD_REASON,
  isCeoFactoryCard,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { sentence } from "./voicePrompts.ts";

/** A tool call from Claude's reply, its input still unchecked. */
export interface VoiceToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

/** One `ceo.act` and the words the voice says once it is queued. */
export interface VoiceAct {
  readonly action: CeoCardAction;
  readonly readback: string;
  /** On a factory card, the `ceo.factoryAct` it is; `action` then says the same in card terms. */
  readonly factory?: CeoFactoryAction;
}

export interface VoicePlan {
  /** At most one action per request; nothing else Claude says changes anything. */
  readonly act: VoiceAct | null;
  /** Claude asked to read more of the thread first; nothing is acted on this round. */
  readonly readMore: string | null;
  /** Sentences for the voice about calls that were not acted on. */
  readonly problems: ReadonlyArray<string>;
}

const ACTION_TOOLS: ReadonlySet<string> = new Set([
  "option",
  "choice",
  "reply",
  "settle",
  "snooze",
  "skip",
]);

const Readback = Schema.optional(Schema.String);
const decodeNumberInput = Schema.decodeUnknownOption(
  Schema.Struct({ number: Schema.Int, readback: Readback }),
);
const decodeOptionInput = Schema.decodeUnknownOption(
  Schema.Struct({
    number: Schema.Int,
    snooze_until: Schema.optional(Schema.String),
    readback: Readback,
  }),
);
const decodeReplyInput = Schema.decodeUnknownOption(
  Schema.Struct({
    message: Schema.String,
    snooze_until: Schema.optional(Schema.String),
    readback: Readback,
  }),
);
const decodeSnoozeInput = Schema.decodeUnknownOption(
  Schema.Struct({ until: Schema.optional(Schema.String), readback: Readback }),
);
const decodeBareInput = Schema.decodeUnknownOption(Schema.Struct({ readback: Readback }));
const decodeReadMoreInput = Schema.decodeUnknownOption(Schema.Struct({ what: Schema.String }));

const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six"];
const spokenNumber = (n: number) => NUMBER_WORDS[n - 1] ?? String(n);

const UNREADABLE = "Something went wrong reading that request; nothing changed.";
const BAD_TIME = "I couldn't use that snooze time, so nothing changed.";
/** What the voice says for any action but skip on a card whose question CEO mode can't read. */
const QUESTION_UNREAD = `Nothing changed: ${CEO_QUESTION_UNREAD_REASON}`;

/** Has a clock time and says which zone it is in, so it names one instant. */
const ZONED_TIME = /T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * A snooze time from Claude as UTC ISO, or null when it is unreadable, has no zone, or has
 * already passed (a past snooze would wake the thread at once).
 */
export function parseSnoozeTime(text: string, nowMs: number): string | null {
  const trimmed = text.trim();
  if (!ZONED_TIME.test(trimmed)) return null;
  const parsed = DateTime.make(trimmed);
  if (Option.isNone(parsed)) return null;
  return DateTime.toEpochMillis(parsed.value) > nowMs ? DateTime.formatIso(parsed.value) : null;
}

const readbackOr = (readback: string | undefined, fallback: string) => {
  const spoken = readback?.replace(/\s+/g, " ").trim();
  return spoken === undefined || spoken === "" ? fallback : spoken;
};

type Built = { readonly act: VoiceAct } | { readonly problem: string };
type SnoozeRequest = { readonly snoozeAfter?: CeoSnoozeAfter } | { readonly problem: string };

/** The snooze a time string asks for after a message; absent text asks for none. */
function snoozeAfterMessage(text: string | undefined, nowMs: number): SnoozeRequest {
  if (text === undefined) return {};
  const until = parseSnoozeTime(text, nowMs);
  return until === null ? { problem: BAD_TIME } : { snoozeAfter: { until } };
}

function buildAct(call: VoiceToolCall, card: CeoCard, nowMs: number): Built {
  switch (call.name) {
    case "option": {
      const input = Option.getOrNull(decodeOptionInput(call.input));
      if (input === null) return { problem: UNREADABLE };
      const options = card.brief.status === "ready" ? card.brief.brief.options : [];
      const option = options[input.number - 1];
      if (option === undefined) {
        return {
          problem: `The card has no option ${spokenNumber(input.number)}; nothing changed.`,
        };
      }
      const snooze = snoozeAfterMessage(input.snooze_until, nowMs);
      if ("problem" in snooze) return snooze;
      return {
        act: {
          action: { kind: "option", index: input.number - 1, ...snooze },
          // The model cannot know whether this will be delivered after the undo window.
          readback: sentence(`Sending option ${spokenNumber(input.number)}: ${option.label}`),
        },
      };
    }
    case "choice": {
      const input = Option.getOrNull(decodeNumberInput(call.input));
      if (input === null) return { problem: UNREADABLE };
      const question = card.question;
      const choice =
        question === null || question.answeredBy !== "card" || question.questionId === null
          ? undefined
          : question.choices[input.number - 1];
      if (choice === undefined)
        return { problem: "That choice isn't on this card; nothing changed." };
      return {
        act: {
          action: { kind: "choice", index: input.number - 1 },
          readback: sentence(`Answering: ${choice.label}`),
        },
      };
    }
    case "reply": {
      const input = Option.getOrNull(decodeReplyInput(call.input));
      const text = input?.message.trim() ?? "";
      if (input === null || text === "") return { problem: UNREADABLE };
      const snooze = snoozeAfterMessage(input.snooze_until, nowMs);
      if ("problem" in snooze) return snooze;
      return {
        act: {
          action: { kind: "reply", text, ...snooze },
          readback: "Sending that.",
        },
      };
    }
    case "snooze": {
      const input = Option.getOrNull(decodeSnoozeInput(call.input));
      if (input === null) return { problem: UNREADABLE };
      if (input.until === undefined) {
        return {
          act: {
            action: { kind: "snooze" },
            readback: "Snoozing until 8 AM.",
          },
        };
      }
      const until = parseSnoozeTime(input.until, nowMs);
      if (until === null) return { problem: BAD_TIME };
      return {
        act: {
          action: { kind: "snooze", until },
          readback: "Snoozing.",
        },
      };
    }
    case "settle": {
      const input = Option.getOrNull(decodeBareInput(call.input));
      if (input === null) return { problem: UNREADABLE };
      return {
        act: { action: { kind: "settle" }, readback: "Settling it." },
      };
    }
    case "skip": {
      const input = Option.getOrNull(decodeBareInput(call.input));
      if (input === null) return { problem: UNREADABLE };
      return {
        act: { action: { kind: "skip" }, readback: readbackOr(input.readback, "Skipping it.") },
      };
    }
    default:
      return { problem: UNREADABLE };
  }
}

/** The action with a snooze after its message, when it sends one. */
function withSnooze(action: CeoCardAction, snoozeAfter: CeoSnoozeAfter): CeoCardAction | null {
  if (action.kind === "option" && action.snoozeAfter === undefined)
    return { ...action, snoozeAfter };
  if (action.kind === "reply" && action.snoozeAfter === undefined)
    return { ...action, snoozeAfter };
  return null;
}

/** A picked option that acts in the user's name says so on confirming, inside the undo window. */
function withOutsideEffect(act: VoiceAct, card: CeoCard): VoiceAct {
  if (act.action.kind !== "option" || card.brief.status !== "ready") return act;
  const effect = sentence(card.brief.brief.options[act.action.index]?.outsideEffect ?? "");
  return effect === "" ? act : { ...act, readback: `${sentence(act.readback)} ${effect}` };
}

const NOT_ON_FACTORY_CARDS =
  "A factory card can't be settled, snoozed or rechecked; nothing changed. Say skip to move on.";
const FACTORY_SNOOZE_SKIPPED = "I skipped the snooze: a factory card can't be snoozed.";

function buildFactoryAct(call: VoiceToolCall, card: CeoFactoryCard): Built {
  switch (call.name) {
    case "option": {
      const input = Option.getOrNull(decodeOptionInput(call.input));
      if (input === null) return { problem: UNREADABLE };
      const option = card.options[input.number - 1];
      if (option === undefined) {
        return {
          problem: `The card has no option ${spokenNumber(input.number)}; nothing changed.`,
        };
      }
      const effect = sentence(option.outsideEffect ?? "");
      const readback = sentence(`Choosing option ${spokenNumber(input.number)}: ${option.label}`);
      return {
        act: {
          action: { kind: "option", index: input.number - 1 },
          factory: { kind: "option", key: option.key },
          readback: effect === "" ? readback : `${readback} ${effect}`,
        },
      };
    }
    case "reply": {
      const input = Option.getOrNull(decodeReplyInput(call.input));
      const text = input?.message.trim() ?? "";
      if (input === null || text === "") return { problem: UNREADABLE };
      if (!card.acceptsText) {
        return {
          problem: "This card takes one of its options, not your own words; nothing changed.",
        };
      }
      return {
        act: {
          action: { kind: "reply", text },
          factory: { kind: "reply", text },
          readback:
            card.kind === "split_approval"
              ? "Asking the lead to redo the split."
              : "Sending your answer to the lead.",
        },
      };
    }
    case "skip": {
      const input = Option.getOrNull(decodeBareInput(call.input));
      if (input === null) return { problem: UNREADABLE };
      return {
        act: {
          action: { kind: "skip" },
          factory: { kind: "skip" },
          readback: readbackOr(input.readback, "Skipping it."),
        },
      };
    }
    case "choice":
      return { problem: "Pick one of the card's numbered options instead; nothing changed." };
    default:
      return { problem: NOT_ON_FACTORY_CARDS };
  }
}

/** A factory card takes an option, a typed answer when it allows one, or a skip; one per request. */
function planFactoryVoiceAction(
  calls: ReadonlyArray<VoiceToolCall>,
  card: CeoFactoryCard,
): VoicePlan {
  if (calls.some((call) => call.name === "refresh")) {
    return { act: null, readMore: null, problems: [NOT_ON_FACTORY_CARDS] };
  }
  const readMore = calls.find((call) => call.name === "read_more");
  if (readMore !== undefined) {
    const what = Option.getOrNull(decodeReadMoreInput(readMore.input))?.what ?? "the card";
    return { act: null, readMore: what, problems: [] };
  }
  const [first, ...rest] = calls.filter((call) => ACTION_TOOLS.has(call.name));
  if (first === undefined) return { act: null, readMore: null, problems: [] };
  const built = buildFactoryAct(first, card);
  if ("problem" in built) return { act: null, readMore: null, problems: [built.problem] };
  const snoozeUntil =
    first.name === "option"
      ? Option.getOrNull(decodeOptionInput(first.input))?.snooze_until
      : first.name === "reply"
        ? Option.getOrNull(decodeReplyInput(first.input))?.snooze_until
        : undefined;
  return {
    act: built.act,
    readMore: null,
    problems: [
      ...(snoozeUntil === undefined ? [] : [FACTORY_SNOOZE_SKIPPED]),
      ...rest.map((call) => `I skipped the extra ${call.name} request.`),
    ],
  };
}

/**
 * What Claude's tool calls do on the current card. The first action tool is the action; a snooze
 * right after an option or reply rides along with it, and any other action is reported as not
 * done, because a second action on the same card is refused while the first is pending.
 */
export function planVoiceAction(
  calls: ReadonlyArray<VoiceToolCall>,
  card: CeoAnyCard,
  nowMs: number,
): VoicePlan {
  if (isCeoFactoryCard(card)) return planFactoryVoiceAction(calls, card);
  // A recheck always stands alone, even if the model also proposed sending a reply.
  const refresh = calls.find((call) => call.name === "refresh");
  if (refresh) {
    const question = Option.getOrNull(decodeReadMoreInput(refresh.input))
      ?.what.trim()
      .slice(0, 2000);
    return {
      act: {
        action: { kind: "refresh", ...(question ? { question } : {}) },
        readback: "Checking now. I’ll bring this back when it’s ready.",
      },
      readMore: null,
      problems: [],
    };
  }
  const readMore = calls.find((call) => call.name === "read_more");
  if (readMore !== undefined) {
    const what = Option.getOrNull(decodeReadMoreInput(readMore.input))?.what ?? "the thread";
    return { act: null, readMore: what, problems: [] };
  }
  const [first, ...rest] = calls.filter((call) => ACTION_TOOLS.has(call.name));
  if (first === undefined) return { act: null, readMore: null, problems: [] };
  // CEO mode refuses these too; refused here, nothing reaches `ceo.act` at all.
  if (card.questionUnread && first.name !== "skip") {
    return { act: null, readMore: null, problems: [QUESTION_UNREAD] };
  }
  const built = buildAct(first, card, nowMs);
  if ("problem" in built) return { act: null, readMore: null, problems: [built.problem] };
  let act = built.act;
  const problems: Array<string> = [];
  for (const [index, call] of rest.entries()) {
    if (index === 0 && call.name === "snooze") {
      const input = Option.getOrNull(decodeSnoozeInput(call.input));
      // An unreadable snooze must not turn into the default one.
      if (input === null) return { act: null, readMore: null, problems: [UNREADABLE] };
      const snooze: SnoozeRequest =
        input.until === undefined ? { snoozeAfter: {} } : snoozeAfterMessage(input.until, nowMs);
      if ("problem" in snooze) return { act: null, readMore: null, problems: [snooze.problem] };
      const action = withSnooze(act.action, snooze.snoozeAfter ?? {});
      if (action !== null) {
        const then = input.until === undefined ? "snoozing until 8 AM." : "snoozing.";
        act = { action, readback: `${act.readback.replace(/[.!]$/, "")}, then ${then}` };
        continue;
      }
    }
    problems.push(`I skipped the extra ${call.name} request.`);
  }
  return { act: withOutsideEffect(act, card), readMore: null, problems };
}
