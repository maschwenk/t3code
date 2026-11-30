import {
  type EnvironmentId,
  isDelegatedAppThread,
  type NextStepOffer,
  type OrchestrationV2Run,
  type RunId,
} from "@t3tools/contracts";
import { endedRunForNextSteps, offeredNextSteps } from "@t3tools/client-runtime/state/next-steps";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useMediaQuery } from "../../hooks/useMediaQuery";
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
  /** The first pill's message as grey text in the empty composer, until Escape dismisses it. */
  readonly suggestion: string | null;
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
    serverConfig.environment.capabilities.nextStepPills === true &&
    thread !== undefined &&
    // Helper threads another agent drives have no one to tap a pill.
    !isDelegatedAppThread(thread.source);
  // Tab is the only way to accept grey text, so skip it on devices with no mouse or trackpad.
  const hasFinePointer = useMediaQuery("(any-pointer: fine)");
  const ended = enabled ? endedRunForNextSteps(thread.latestRun, runs) : null;
  const { data } = useEnvironmentQuery(
    ended !== null && thread !== undefined
      ? orchestrationEnvironment.v2.nextSteps({ environmentId, input: { threadId: thread.id } })
      : null,
  );
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const offer = ended === null ? null : offeredNextSteps(data, thread?.latestRun, runs);
  const first = offer?.pills[0]?.message ?? null;
  return {
    available: ended !== null,
    offer,
    suggestion:
      hasFinePointer && offer !== null && !dismissed.has(dismissKey(environmentId, offer.runId))
        ? first
        : null,
    dismissSuggestion: () => {
      if (offer === null) return;
      dismissedKeys = new Set(dismissedKeys).add(dismissKey(environmentId, offer.runId));
      for (const listener of listeners) listener();
    },
  };
}
