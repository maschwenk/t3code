import { withoutTrailingLocationContext } from "@t3tools/shared/locationContext";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { lastFinishedReply } from "../orchestration-v2/CompletionNotificationTriage.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { awaitRequestCard } from "./requestCard.ts";

// A lock screen banner shows about four lines of body text.
const MAX_ALERT_TEXT_LENGTH = 180;
// Generation starts when the alert becomes certain, about five seconds before it sends.
const GENERATION_TIMEOUT = Duration.seconds(20);
// Runs end at human pace; this covers every alert still being readied.
const REMEMBERED_RUNS = 200;

function clip(text: string): string | undefined {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return undefined;
  return flat.length <= MAX_ALERT_TEXT_LENGTH
    ? flat
    : `${flat.slice(0, MAX_ALERT_TEXT_LENGTH - 3).trimEnd()}...`;
}

/** The model's sentence as alert text, without the quotes or markdown models sometimes add. */
export function cleanSummary(summary: string): string | undefined {
  return clip(summary.replace(/\*\*|__|`/g, "").replace(/^["'“‘]+|["'”’]+$/g, ""));
}

const APPROVAL_VERB: Record<string, string> = {
  command: "Run",
  "file-read": "Read",
  "file-change": "Edit",
  permission: "Allow",
};

/** What a waiting thread asks: its question, or what it wants approved. */
export function requestAlertText(item: OrchestrationV2TurnItem | null | undefined) {
  if (item?.type === "user_input_request") {
    const [first, ...rest] = item.questions;
    if (first === undefined) return undefined;
    return clip(rest.length === 0 ? first.question : `${first.question} (+${rest.length} more)`);
  }
  if (item?.type === "approval_request") {
    const what = item.prompt?.trim() || item.reason?.trim();
    if (!what) return undefined;
    const verb = APPROVAL_VERB[item.requestKind];
    if (item.requestKind === "mcp-elicitation" && item.appName) {
      return clip(`${item.appName}: ${what}`);
    }
    return clip(verb === undefined ? what : `${verb}: ${what}`);
  }
  return undefined;
}

export class AlertText extends Context.Service<
  AlertText,
  {
    /** Starts the summary for a run that is about to alert, so the alert need not wait long. */
    readonly prepare: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
    /**
     * The run's one-sentence summary once written; none when summaries are off, the model fails,
     * or `timeout` passes first. Never fails.
     */
    readonly completionSummary: (
      threadId: ThreadId,
      runId: RunId,
      timeout: Duration.Input,
    ) => Effect.Effect<string | undefined>;
    /** The question or approval a waiting thread shows. Never fails. */
    readonly requestText: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<string | undefined>;
  }
>()("t3/push/alertText") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const scope = yield* Effect.scope;
  const summaries = new Map<RunId, Deferred.Deferred<string | undefined>>();

  const generate = Effect.fn("AlertText.generate")(
    function* (threadId: ThreadId, runId: RunId) {
      const settings = yield* serverSettings.getSettings;
      if (!settings.notificationSummaries) return undefined;
      const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        latestRunLimit: 3,
      });
      const run = runs.find((candidate) => candidate.id === runId);
      if (run === undefined) return undefined;
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
      });
      const reply = lastFinishedReply(messages, runId);
      const project = yield* projects.get(thread.projectId);
      if (reply === undefined || Option.isNone(project)) return undefined;
      const request = withoutTrailingLocationContext(
        messages.find((message) => message.id === run.userMessageId)?.text ?? "",
      );
      const { summary } = yield* textGeneration
        .summarizeCompletion({
          cwd: thread.worktreePath ?? project.value.workspaceRoot,
          title: thread.title,
          request,
          reply,
          modelSelection: resolveProjectSettings(settings, thread.projectId).settings
            .textGenerationModelSelection,
        })
        .pipe(Effect.timeout(GENERATION_TIMEOUT));
      yield* Effect.logInfo("completion alert summarized", { threadId, runId });
      return cleanSummary(summary);
    },
    (effect, threadId, runId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("completion alert summary failed; using the reply's opening", {
                threadId,
                runId,
                cause,
              }).pipe(Effect.as(undefined)),
        ),
      ),
  );

  const ensure = (threadId: ThreadId, runId: RunId) =>
    Effect.suspend(() => {
      const existing = summaries.get(runId);
      if (existing !== undefined) return Effect.succeed(existing);
      const summary = Deferred.makeUnsafe<string | undefined>();
      summaries.set(runId, summary);
      if (summaries.size > REMEMBERED_RUNS) {
        const oldest = summaries.keys().next().value;
        if (oldest !== undefined) summaries.delete(oldest);
      }
      // Forked into the service scope so an alert that stops waiting does not cancel it.
      return generate(threadId, runId).pipe(
        Effect.flatMap((text) => Deferred.succeed(summary, text)),
        Effect.forkIn(scope),
        Effect.as(summary),
      );
    });

  return AlertText.of({
    prepare: Effect.fn("AlertText.prepare")(function* (threadId, runId) {
      yield* ensure(threadId, runId);
    }),
    completionSummary: Effect.fn("AlertText.completionSummary")(
      function* (threadId, runId, timeout) {
        const summary = yield* ensure(threadId, runId);
        return Option.getOrUndefined(
          yield* Deferred.await(summary).pipe(Effect.timeoutOption(timeout)),
        );
      },
    ),
    requestText: Effect.fn("AlertText.requestText")(
      function* (threadId, requestId) {
        const { item } = yield* awaitRequestCard(
          projections.getRuntimeResponseContext(threadId, requestId),
        );
        return requestAlertText(item);
      },
      Effect.catchCause((cause) =>
        Effect.logDebug("direct push alert goes without its question text", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(AlertText, make);
