import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as ServerConfig from "../config.ts";
import { lastFinishedReply } from "../orchestration-v2/CompletionNotificationTriage.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import type * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { awaitRequestCard } from "../push/requestCard.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import { turnTokenSample, type TurnTokenSample } from "./ceoFleet.ts";

export class CeoThreadReadError extends Schema.TaggedError<CeoThreadReadError>()(
  "CeoThreadReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "CTO mode could not read the threads.";
  }
}

export class CeoCommandSendError extends Schema.TaggedError<CeoCommandSendError>()(
  "CeoCommandSendError",
  { commandType: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `CTO mode could not send ${this.commandType}.`;
  }
}

/** A pending request and the card it shows, as a tap reads it. */
export interface CeoRequestView {
  readonly pending: boolean;
  /**
   * How it is answered: `live` while its turn waits for the answer, `message` by the user's next
   * message, `none` when it can no longer be answered (its provider session is gone).
   */
  readonly answer: "live" | "message" | "none";
  readonly item: OrchestrationV2TurnItem | null;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | null;
}

/** What a quick reply reads of a run to tell whether the card is still current. */
export type CeoRunSummary = Pick<OrchestrationV2Run, "id" | "ordinal" | "status" | "startedAt">;

/** Something that can change the line or the fleet. */
export type CeoThreadChange =
  /** The thread's shell may have changed: a run, question, plan, settle, snooze or visit. */
  | { readonly kind: "thread"; readonly threadId: ThreadId }
  /** A provider turn ended, with what it spent. */
  | { readonly kind: "tokens"; readonly turnId: string; readonly sample: TurnTokenSample };

// A command the orchestrator turned down because the thread changed under it: the card is stale.
const STALE_DISPATCH_ERRORS: ReadonlySet<string> = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
]);

/** Besides `thread.*`: a thread's runs, questions and plan, and the background work it waits on. */
const SHELL_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "runtime-request.updated",
  "plan.updated",
  "run.background-work-cancelled",
  "subagent.updated",
  "provider-thread.updated",
]);

/** Whether an event of this type can change what the thread's shell says. */
export function changesShell(type: OrchestrationV2DomainEvent["type"]): boolean {
  return type.startsWith("thread.") || SHELL_EVENTS.has(type);
}

function toChange(event: OrchestrationV2DomainEvent): CeoThreadChange | null {
  if (event.type === "provider-turn.updated") {
    const sample = turnTokenSample(event.payload);
    return sample === null ? null : { kind: "tokens", turnId: event.payload.id, sample };
  }
  return changesShell(event.type) ? { kind: "thread", threadId: event.threadId } : null;
}

/** What CTO mode reads from the threads and sends into them. */
export class CeoThreadSource extends Context.Service<
  CeoThreadSource,
  {
    /** Shells of non-archived threads: all of them, or only `threadIds`. */
    readonly shells: (
      threadIds?: ReadonlyArray<ThreadId>,
    ) => Effect.Effect<ReadonlyArray<OrchestrationV2ThreadShell>, CeoThreadReadError>;
    readonly changes: Stream.Stream<CeoThreadChange>;
    /** For a pending question the latest executed run may be buried behind unstarted messages. */
    readonly runs: (
      threadId: ThreadId,
      forPendingReply?: boolean,
    ) => Effect.Effect<ReadonlyArray<CeoRunSummary>, CeoThreadReadError>;
    readonly request: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<CeoRequestView, CeoThreadReadError>;
    /** The run's last finished assistant reply. */
    readonly lastReply: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<string | undefined, CeoThreadReadError>;
    /** Sends as the user would from a client; `stale` when the thread changed under it. */
    readonly send: (
      command: OrchestrationV2Command,
      source: "web" | "mobile",
    ) => Effect.Effect<"sent" | "stale", CeoCommandSendError>;
    readonly limits: Effect.Effect<{
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly limitSources: ReadonlyArray<UsageLimitSourceSnapshot>;
    }>;
  }
>()("t3/ceoMode/CeoThreadSource") {}

const readFailed = (cause: unknown) => new CeoThreadReadError({ cause });

export const layer = Layer.effect(
  CeoThreadSource,
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const limitSources = yield* UsageLimitSources.UsageLimitSources;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    // What the WebSocket's message intake reads, so a card's message runs exactly like a typed one.
    const intakeContext = yield* Effect.context<
      | ThreadManagementService.ThreadManagementService
      | ThreadLaunchService.ThreadLaunchService
      | FileSystem.FileSystem
      | ServerConfig.ServerConfig
      | ServerSettings.ServerSettingsService
      | DocumentText.DocumentText
    >();

    return CeoThreadSource.of({
      shells: Effect.fn("CeoThreadSource.shells")(function* (threadIds?: ReadonlyArray<ThreadId>) {
        const snapshot = yield* orchestrator
          .getShellSnapshot({
            location: "active",
            ...(threadIds === undefined ? {} : { threadIds }),
          })
          .pipe(Effect.mapError(readFailed));
        return snapshot.threads;
      }),
      changes: orchestrator.streamDomainEvents.pipe(
        Stream.map(toChange),
        Stream.filter((change): change is CeoThreadChange => change !== null),
        Stream.catchCause(() => Stream.empty),
      ),
      runs: Effect.fn("CeoThreadSource.runs")(function* (
        threadId: ThreadId,
        forPendingReply = false,
      ) {
        const { runs } = yield* projections
          .getThreadRecords(
            threadId,
            ["runs"],
            forPendingReply
              ? {
                  runStatuses: ["preparing", "starting", "running", "waiting"],
                  includeLatestExecutedRun: true,
                }
              : { latestRunLimit: 3 },
          )
          .pipe(Effect.mapError(readFailed));
        return runs;
      }),
      request: Effect.fn("CeoThreadSource.request")(function* (
        threadId: ThreadId,
        requestId: RuntimeRequestId,
      ) {
        const { request, item } = yield* awaitRequestCard(
          projections.getRuntimeResponseContext(threadId, requestId),
        ).pipe(Effect.mapError(readFailed));
        const capability = request?.responseCapability.type;
        const byMessage =
          capability === "message" ||
          (item?.type === "user_input_request" && item.responseMode === "message");
        return {
          pending: request?.status === "pending",
          answer: byMessage ? "message" : capability === "live" ? "live" : "none",
          item: item ?? null,
          questions: item?.type === "user_input_request" ? item.questions : null,
        } satisfies CeoRequestView;
      }),
      lastReply: Effect.fn("CeoThreadSource.lastReply")(function* (
        threadId: ThreadId,
        runId: RunId,
      ) {
        const { messages } = yield* projections
          .getThreadRecords(threadId, ["messages"], { messageRunIds: [runId] })
          .pipe(Effect.mapError(readFailed));
        return lastFinishedReply(messages, runId);
      }),
      send: Effect.fn("CeoThreadSource.send")(function* (
        command: OrchestrationV2Command,
        source: "web" | "mobile",
      ) {
        return yield* ThreadMessageIntake.dispatchCommand(
          ThreadManagementService.withCreationProvenance(command, {
            createdBy: "user",
            creationSource: source,
          }),
          { managesProviders: false },
        ).pipe(
          Effect.provide(intakeContext),
          Effect.as("sent" as const),
          Effect.catch((error) =>
            STALE_DISPATCH_ERRORS.has(error._tag)
              ? Effect.succeed("stale" as const)
              : Effect.fail(new CeoCommandSendError({ commandType: command.type, cause: error })),
          ),
        );
      }),
      limits: Effect.all({
        providers: providerRegistry.getProviders,
        limitSources: limitSources.current,
      }),
    });
  }),
);
