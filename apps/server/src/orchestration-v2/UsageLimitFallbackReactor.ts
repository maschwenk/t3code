import {
  CommandId,
  isDelegatedAppThread,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { fallbackProviderReady } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";

/**
 * Continues a thread whose turn failed on a usage limit on the configured fallback model, the way
 * a user switching models and pressing Resume does, so the context handoff runs.
 */
export class UsageLimitFallbackReactor extends Context.Service<
  UsageLimitFallbackReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/UsageLimitFallbackReactor") {}

const sameModel = (left: ModelSelection, right: ModelSelection) =>
  left.instanceId === right.instanceId && left.model === right.model;

const modelName = (providers: ReadonlyArray<ServerProvider>, selection: ModelSelection) =>
  providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model)?.name ?? selection.model;

// The server's zone is the user's own for a local environment; the zone name keeps it exact.
const RESET_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

function usageLimitFallbackNote(input: {
  readonly limited: string;
  readonly fallback: string;
  readonly resetAt: string | null | undefined;
}): string {
  const resetMs = input.resetAt == null ? Number.NaN : Date.parse(input.resetAt);
  const resets = Number.isFinite(resetMs) ? ` (resets ${RESET_FORMAT.format(resetMs)})` : "";
  return `${input.limited} hit its usage limit${resets}. Continued on ${input.fallback}.`;
}

/** Follows Resume links back to the message's first run, so the fallback runs a message once. */
function fallbackAlreadyRan(
  runs: ReadonlyArray<OrchestrationV2Run>,
  failed: OrchestrationV2Run,
  fallback: ModelSelection,
): boolean {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const seen = new Set<OrchestrationV2Run["id"]>();
  for (
    let run: OrchestrationV2Run | undefined = failed;
    run !== undefined && !seen.has(run.id);
    run =
      run.manualContinuationOfRunId === undefined
        ? undefined
        : byId.get(run.manualContinuationOfRunId)
  ) {
    seen.add(run.id);
    if (sameModel(run.modelSelection, fallback)) return true;
  }
  return false;
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

  const handle: UsageLimitFallbackReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated" || event.payload.status !== "failed") return;
      const settings = yield* serverSettings.getSettings;
      const fallback = settings.usageLimitFallbackModelSelection;
      if (fallback === null) return;
      const { thread, runs, turnItems } = yield* engine.getThreadRecords(
        event.threadId,
        ["runs", "turnItems"],
        {
          turnItemTypes: ["error", "run_interrupt_request"],
          turnItemRunIds: [event.payload.id],
        },
      );
      const failed = usageLimitBlockedRun(runs, turnItems, null);
      // Delegated threads keep the model their parent chose, and the parent already got the
      // failure. A same-instance switch has no handoff to carry an unfinished turn.
      if (
        failed?.id !== event.payload.id ||
        thread.archivedAt !== null ||
        thread.deletedAt !== null ||
        thread.settledOverride === "settled" ||
        isDelegatedAppThread(thread) ||
        fallback.instanceId === failed.modelSelection.instanceId ||
        turnItems.some((item) => item.type === "run_interrupt_request") ||
        fallbackAlreadyRan(runs, failed, fallback)
      )
        return;
      const providers = yield* providerRegistry.getProviders;
      if (
        !fallbackProviderReady({
          selection: fallback,
          providers,
          now: DateTime.toEpochMillis(yield* DateTime.now),
          settings,
          projectId: thread.projectId,
        })
      )
        return;
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`usage-limit-fallback:${failed.id}`),
        messageId: MessageId.make(`usage-limit-fallback:${failed.id}`),
        threadId: event.threadId,
        manualContinuationOfRunId: failed.id,
        modelSelection: fallback,
        text: "",
        attachments: [],
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: usageLimitFallbackNote({
            limited: modelName(providers, failed.modelSelection),
            fallback: modelName(providers, fallback),
            resetAt: latestRootProviderFailure(failed, turnItems)?.resetAt,
          }),
        },
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("continuing a usage-limited thread on the fallback model failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: UsageLimitFallbackReactor["Service"]["start"] = Effect.fn(
    "UsageLimitFallbackReactor.start",
  )(function* () {
    const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
    // Live events only, so an old limited thread does not switch models when the server starts.
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "failed"
          ? threadReactions.run(event.threadId, handle(event))
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("usage limit fallback event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies UsageLimitFallbackReactor["Service"];
});

export const layer = Layer.effect(UsageLimitFallbackReactor, make);
