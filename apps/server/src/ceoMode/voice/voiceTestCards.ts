import type {
  CeoBrief,
  CeoBriefOption,
  CeoCard,
  CeoPendingQuestion,
} from "@t3tools/contracts/ceoMode";
import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { HOME_PROJECT } from "../testkit.ts";

const VOICE_THREAD = ThreadId.make("thread:voice");

const MERGE_OPTIONS: ReadonlyArray<CeoBriefOption> = [
  {
    label: "Merge it",
    messageToThread: "Merge the pull request.",
    after: "keep",
    snoozeUntil: null,
    outsideEffect: null,
  },
  {
    label: "Merge, check tomorrow",
    messageToThread: "Merge it and report the nightly run.",
    after: "snooze",
    snoozeUntil: "2026-12-11T15:00:00.000Z",
    outsideEffect: null,
  },
  {
    label: "Done here",
    messageToThread: null,
    after: "settle",
    snoozeUntil: null,
    outsideEffect: null,
  },
];

/** A card's options where the second posts in Slack as the user. */
export const SLACK_OPTIONS: ReadonlyArray<CeoBriefOption> = [
  {
    label: "Merge it",
    messageToThread: "Merge the pull request.",
    after: "keep",
    snoozeUntil: null,
    outsideEffect: null,
  },
  {
    label: "Post the update",
    messageToThread: "Post the release note in #eng.",
    after: "settle",
    snoozeUntil: null,
    outsideEffect: 'Posts "Release 1.4 is out" to #eng in Slack as you.',
  },
];

export function voiceBrief(
  options: ReadonlyArray<CeoBriefOption> = MERGE_OPTIONS,
  spokenText = "The login test fix is pushed and its checks passed.",
): CeoBrief {
  return {
    verdict: "decide",
    confidence: "high",
    headline: "The login test fix is pushed and green.",
    needs: "Merge it.",
    pendingQuestion: null,
    options,
    recommended: 0,
    spokenText,
    snoozeUntil: null,
    wakeReason: null,
    looseEnds: [],
    factsDigest: "",
    unverified: [],
    threadId: VOICE_THREAD,
    briefKey: "run:voice|-|-|active",
    fromRunId: RunId.make("run:voice"),
    writtenAt: "2026-12-10T14:55:00.000Z",
    writer: { kind: "summary", modelSelection: null, durationMs: 1_000 },
  };
}

export const DATABASE_QUESTION: CeoPendingQuestion = {
  requestId: RuntimeRequestId.make("request:voice"),
  kind: "question",
  text: "Which database should the migration run on?",
  questionId: "q1",
  choices: [{ label: "Staging" }, { label: "Production" }],
  acceptsTypedAnswer: true,
  answeredBy: "card",
};

/** A finished thread whose brief is ready, with three options. */
export function voiceCard(overrides: Partial<CeoCard> = {}): CeoCard {
  return {
    threadId: VOICE_THREAD,
    projectId: HOME_PROJECT,
    title: "Fix the flaky login test",
    reason: "finished",
    since: "2026-12-10T14:00:00.000Z",
    runId: RunId.make("run:voice"),
    briefKey: "run:voice|-|-|active",
    skipped: false,
    question: null,
    questionUnread: false,
    brief: { status: "ready", brief: voiceBrief() },
    ...overrides,
  };
}
