import {
  CEO_BRIEF_MAX_OPTIONS,
  CEO_OPTION_LABEL_MAX_LENGTH,
  type CeoBriefContent,
  type CeoBriefFallbackReason,
  type CeoLineReason,
  type CeoPendingQuestion,
} from "@t3tools/contracts/ceoMode";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as NextStepPills from "../orchestration-v2/NextStepPills.ts";
import * as AlertText from "../push/alertText.ts";
import type { SettledTooEarlySignal } from "./ceoLine.ts";

export class BriefWriteError extends Schema.TaggedError<BriefWriteError>()("BriefWriteError", {
  threadId: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not write the brief for this thread.";
  }
}

export interface BriefRequest {
  readonly recheck?: string;
  readonly thread: OrchestrationV2ThreadShell;
  readonly reason: CeoLineReason;
  readonly briefKey: string;
  /** The run the card is about. */
  readonly runId: RunId | null;
  /** The open question or approval, read from the thread, for a waiting card. */
  readonly question: CeoPendingQuestion | null;
  /** The brief model from settings, already resolved to its default when unset. */
  readonly modelSelection: ModelSelection;
  readonly settledSignal: SettledTooEarlySignal | null;
}

export interface WrittenBrief {
  readonly content: CeoBriefContent;
  /** Names the writer in the brief, such as `summary`. */
  readonly writerKind: string;
  /** The model that wrote it, when one model did. */
  readonly modelSelection: ModelSelection | null;
  /** Set when the agent writer failed or ran out of time and the summary stands in for it. */
  readonly fallback?: { readonly reason: CeoBriefFallbackReason };
  /**
   * Set with a fallback whose cause won't pass by itself, such as a brief model that can't run a
   * read-only agent, so CEO mode doesn't ask the writer again until the thread changes.
   */
  readonly lasting?: true;
}

/**
 * Writes the brief for one card. CEO mode calls it for the cards within the read-ahead depth while
 * a client is subscribed, caches what it returns until the thread changes, and adds the thread,
 * key, run and timing itself. A writer must never write to the thread it reads.
 */
export class BriefWriter extends Context.Service<
  BriefWriter,
  { readonly write: (request: BriefRequest) => Effect.Effect<WrittenBrief, BriefWriteError> }
>()("t3/ceoMode/BriefWriter") {}

/** An option label within the card's limit, cut at a word when one is near. */
export function clipOptionLabel(label: string): string {
  const flat = label.replace(/\s+/g, " ").trim();
  if (flat.length <= CEO_OPTION_LABEL_MAX_LENGTH) return flat;
  const cut = flat.slice(0, CEO_OPTION_LABEL_MAX_LENGTH - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > CEO_OPTION_LABEL_MAX_LENGTH / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const SUMMARY_WAIT = "20 seconds";
const PILL_WAIT = "30 seconds";

// Null would claim the option does nothing outside the thread, which this writer can't know.
const UNCHECKED_OUTSIDE_EFFECT =
  "Not checked: written from the run summary, so what this does outside the thread is unknown.";

const SETTLED_NEEDS: Record<SettledTooEarlySignal, string> = {
  open_pull_request: "Settled with a pull request still open. Leave it settled?",
  asks: "Settled right after asking you something. Leave it settled?",
  promises: "Settled after a follow-up was promised. Leave it settled?",
};

/**
 * The quick writer: the run's one-sentence completion summary as the headline and its next-step
 * pills as the options. It checks nothing, so its briefs are low confidence. The agent writer
 * falls back to it.
 */
export const makeSummaryWriter: Effect.Effect<
  BriefWriter["Service"]["write"],
  never,
  AlertText.AlertText | NextStepPills.NextStepPills
> = Effect.gen(function* () {
  const alertText = yield* AlertText.AlertText;
  const pills = yield* NextStepPills.NextStepPills;

  return Effect.fn("BriefWriter.summary")(function* (request) {
    const { thread, question } = request;
    if (request.reason === "waiting") {
      const asked = question?.text ?? "The agent is waiting on you.";
      return {
        content: {
          verdict: "decide",
          confidence: "low",
          headline: asked,
          needs:
            question?.kind === "approval"
              ? "Your approval, in the thread."
              : "An answer to its question.",
          pendingQuestion: question?.text ?? null,
          options: [],
          recommended: null,
          spokenText: `${thread.title} is waiting on you. ${asked}`,
          snoozeUntil: null,
          wakeReason: null,
          looseEnds: [],
          factsDigest: "",
          unverified: [],
        },
        writerKind: "summary",
        modelSelection: null,
      } satisfies WrittenBrief;
    }
    const runId = request.runId;
    const [summary, offered] =
      runId === null
        ? [undefined, []]
        : yield* Effect.all(
            [
              alertText.completionSummary(thread.id, runId, SUMMARY_WAIT),
              pills.awaitPills(thread.id, runId, PILL_WAIT),
            ],
            { concurrency: 2 },
          );
    const options = offered.slice(0, CEO_BRIEF_MAX_OPTIONS).map((pill) => ({
      label: clipOptionLabel(pill.label),
      messageToThread: pill.message,
      after: "keep" as const,
      snoozeUntil: null,
      outsideEffect: UNCHECKED_OUTSIDE_EFFECT,
    }));
    const headline = summary ?? thread.title;
    const needs =
      request.settledSignal !== null
        ? SETTLED_NEEDS[request.settledSignal]
        : options.length > 0
          ? "Pick the next step, or settle it."
          : "nothing";
    return {
      content: {
        verdict: options.length > 0 || request.settledSignal !== null ? "decide" : "settle",
        confidence: "low",
        headline,
        needs,
        pendingQuestion: null,
        options,
        recommended: options.length > 0 ? 0 : null,
        spokenText: headline,
        snoozeUntil: null,
        wakeReason: null,
        looseEnds: [],
        factsDigest: "",
        unverified: ["Written from the run summary and next-step pills. Nothing was checked."],
      },
      writerKind: "summary",
      modelSelection: null,
    } satisfies WrittenBrief;
  });
});
