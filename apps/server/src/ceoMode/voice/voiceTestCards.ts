import {
  type CeoBrief,
  type CeoBriefOption,
  type CeoCard,
  type CeoFactoryCard,
  type CeoPendingQuestion,
  FactoryAskId,
  FactoryProjectId,
  FactoryTaskId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";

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

/** A factory card asking to merge a reviewed pull request, first in the line. */
export function voiceFactoryCard(overrides: Partial<CeoFactoryCard> = {}): CeoFactoryCard {
  return {
    askId: FactoryAskId.make("factory-ask:merge"),
    kind: "merge",
    cardKey: "factory-ask:merge|2026-12-10T14:50:00.000Z",
    factoryProjectId: FactoryProjectId.make("factory-project:billing"),
    projectTitle: "Billing revamp",
    projectId: HOME_PROJECT,
    leadThreadId: ThreadId.make("thread:lead"),
    taskId: FactoryTaskId.make("factory-task:export"),
    taskTitle: "Export invoices as CSV",
    title: "Merge Export invoices as CSV?",
    body: "Review passed and checks are green.\n\nAdds the CSV export.\n\nhttps://example.test/pr/7",
    pullRequestUrl: "https://example.test/pr/7",
    options: [
      {
        key: "merge",
        label: "Merge",
        outsideEffect: "The lead merges the pull request, then checks it after merge.",
      },
      {
        key: "hold",
        label: "Hold",
        outsideEffect: "Leaves the pull request open. Bring the card back from the factory board.",
      },
    ],
    recommended: "merge",
    acceptsText: false,
    tasks: [],
    since: "2026-12-10T14:50:00.000Z",
    skipped: false,
    position: 0,
    ...overrides,
  };
}

/** The split approval of a two-task project, which also takes a typed answer for the lead. */
export function voiceSplitCard(): CeoFactoryCard {
  return voiceFactoryCard({
    askId: FactoryAskId.make("factory-ask:split"),
    kind: "split_approval",
    cardKey: "factory-ask:split|2026-12-10T14:40:00.000Z",
    taskId: null,
    taskTitle: null,
    title: "Start Billing revamp? 2 tasks",
    body: "",
    pullRequestUrl: null,
    options: [
      { key: "start", label: "Start", outsideEffect: "Starts workers on these tasks." },
      { key: "start_full_stop", label: "Start as full stop", outsideEffect: null },
      { key: "redo", label: "Ask the lead to redo the split", outsideEffect: null },
      { key: "cancel", label: "Cancel", outsideEffect: null },
    ],
    recommended: "start",
    acceptsText: true,
    tasks: [
      {
        title: "Add the invoice table",
        kind: "feature",
        complexity: "normal",
        model: "deepseek-v4.1-flash",
      },
      {
        title: "Speed up the ledger query.",
        kind: "perf",
        complexity: "complex",
        model: "gemini-4-neon",
      },
    ],
  });
}
