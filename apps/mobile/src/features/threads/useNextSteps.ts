import { endedRunForNextSteps, offeredNextSteps } from "@t3tools/client-runtime/state/next-steps";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { NextStepOffer } from "@t3tools/contracts/nextSteps";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

/**
 * The next-step pills for the thread's last ended run. Subscribing is what asks the server for
 * pills after a scheduled or automated run, so it starts only once the thread is open.
 */
export function useNextSteps(
  thread: EnvironmentThreadShell,
  enabled: boolean,
): { readonly runEnded: boolean; readonly offer: NonNullable<NextStepOffer> | null } {
  const structure = useQuietThreadStructure(
    enabled ? { environmentId: thread.environmentId, threadId: thread.id } : null,
  );
  const runs = structure?.projection.runs ?? [];
  const { data } = useEnvironmentQuery(
    enabled && thread.latestRun !== null
      ? orchestrationEnvironment.v2.nextSteps({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  return {
    runEnded: enabled && endedRunForNextSteps(thread.latestRun, runs) !== null,
    offer: enabled ? offeredNextSteps(data, thread.latestRun, runs) : null,
  };
}
