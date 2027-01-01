import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { isDelegatedAppThread, type OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { NextStepOffer } from "@t3tools/contracts/nextSteps";
import { endedRunForNextSteps, offeredNextSteps } from "@t3tools/client-runtime/state/next-steps";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/thread-activity-announcement";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";

// Grey text dismissed with Escape, keyed by environment and run, shared by every mounted composer
// and kept across remounts. Run ids derive from thread ids, which can repeat across environments.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

export interface NextSteps {
  /** Pills are on for this thread and its last run has ended, so Settle and Snooze show. */
  readonly available: boolean;
  /** The model's pills for that run, once they arrive. */
  readonly offer: NonNullable<NextStepOffer> | null;
  /** The first pill or the host's predicted prompt, until Escape dismisses it. */
  readonly suggestion: string | null;
  /** Names the run `suggestion` belongs to, so a later offer counts as a new one. */
  readonly offerId: string | null;
  readonly dismissSuggestion: () => void;
}

/** Next-step pills for the thread's last ended run. Subscribing asks the server for them. */
export function useNextSteps(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): NextSteps {
  const serverConfig = useServerConfigs().get(environmentId);
  const enabled =
    serverConfig?.settings.promptSuggestionsEnabled === true &&
    thread !== undefined &&
    // Helper threads another agent drives have no one to tap a pill.
    !isDelegatedAppThread(thread.source);
  const supportsPills = serverConfig?.environment.capabilities.nextStepPills === true;
  const ended = enabled && supportsPills ? endedRunForNextSteps(thread.latestRun, runs) : null;
  const { data: prediction } = useEnvironmentQuery(
    enabled && !supportsPills && thread.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  const { data } = useEnvironmentQuery(
    ended !== null && thread !== undefined
      ? orchestrationEnvironment.v2.nextSteps({ environmentId, input: { threadId: thread.id } })
      : null,
  );
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const offer = ended === null ? null : offeredNextSteps(data, thread?.latestRun, runs);
  const fallback = supportsPills
    ? null
    : offeredPromptSuggestion(prediction, thread?.latestRun, runs);
  const first = offer?.pills[0]?.message ?? fallback?.text ?? null;
  const runId = offer?.runId ?? fallback?.runId;
  return {
    available: ended !== null,
    offer,
    suggestion:
      runId !== undefined && !dismissed.has(dismissKey(environmentId, runId)) ? first : null,
    offerId: runId ?? null,
    dismissSuggestion: () => {
      if (runId === undefined) return;
      dismissedKeys = new Set(dismissedKeys).add(dismissKey(environmentId, runId));
      for (const listener of listeners) listener();
    },
  };
}
