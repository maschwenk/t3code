import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CeoFleetStats,
  type CeoLine,
  type CeoStreamItem,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironments } from "../../state/environments";

/** The line and the fleet, each as last sent; the stream sends them as separate items. */
export interface CeoView {
  readonly line: CeoLine | null;
  readonly fleet: CeoFleetStats | null;
}

const NO_VIEW: CeoView = { line: null, fleet: null };

export function applyCeoStreamItem(view: CeoView, item: CeoStreamItem): CeoView {
  return item.kind === "line" ? { ...view, line: item.line } : { ...view, fleet: item.fleet };
}

export const ceoModeEnvironment = {
  view: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:ceo-mode:view",
    tag: WS_METHODS.ceoSubscribe,
    // Kept through the hop from the Threads list into the card view and back.
    idleTtlMs: 15_000,
    // `scan` emits its seed first; skipping it keeps the view loading until the line arrives.
    transform: (items) =>
      items.pipe(
        Stream.scan(() => NO_VIEW, applyCeoStreamItem),
        Stream.filter((view) => view !== NO_VIEW),
      ),
  }),
  act: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:ceo-mode:act",
    tag: WS_METHODS.ceoAct,
  }),
  undo: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:ceo-mode:undo",
    tag: WS_METHODS.ceoUndo,
  }),
};

export interface CeoModeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * The connected machines that offer CEO mode and have its Labs switch on. Everywhere else CEO
 * mode stays hidden.
 */
export function useCeoModeEnvironments(): ReadonlyArray<CeoModeEnvironment> {
  const { environments } = useEnvironments();
  return environments.flatMap((environment) =>
    environment.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.ceoMode === true &&
    environment.serverConfig.settings.ceoModeEnabled === true
      ? [{ environmentId: environment.environmentId, label: environment.label }]
      : [],
  );
}
