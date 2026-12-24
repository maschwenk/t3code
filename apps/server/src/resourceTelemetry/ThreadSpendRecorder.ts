import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export type ModelRequestUpdate = Extract<
  ProviderAdapter.ProviderAdapterEvent,
  { readonly type: "model_request.updated" }
>;

export interface ProviderTurnSpendReport {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  /** The run's selection, for turns that do not report the model they ran. */
  readonly modelSelection?: ModelSelection;
}

/**
 * Where orchestration reports model spend as it happens. The live layer in `ThreadSpend.ts`
 * provides it together with `ThreadSpend`; without that layer nothing is counted.
 */
export class ThreadSpendRecorder extends Context.Reference<{
  readonly requestUpdated: (update: ModelRequestUpdate) => Effect.Effect<void>;
  /** Counts a settled turn's reported totals, unless its requests were already counted live. */
  readonly turnCompleted: (report: ProviderTurnSpendReport) => Effect.Effect<void>;
}>("t3/resourceTelemetry/ThreadSpendRecorder", {
  defaultValue: () => ({
    requestUpdated: () => Effect.void,
    turnCompleted: () => Effect.void,
  }),
}) {}
