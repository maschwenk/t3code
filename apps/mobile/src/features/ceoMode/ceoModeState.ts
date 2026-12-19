import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CeoFleetStats,
  type CeoLine,
  CeoModeError,
  type CeoStreamItem,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { useEffect } from "react";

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
  factoryAct: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:ceo-mode:factory-act",
    tag: WS_METHODS.ceoFactoryAct,
  }),
  undo: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:ceo-mode:undo",
    tag: WS_METHODS.ceoUndo,
  }),
};

const isCeoModeError = Schema.is(CeoModeError);

/** Whether a view ended because CEO mode was switched off on its machine. */
export function isCeoModeOff(failure: unknown): boolean {
  return isCeoModeError(failure) && failure.reason === "disabled";
}

// Gives the machine a moment between saying CEO mode is on and serving it, and caps the retries.
const RESUBSCRIBE_DELAY_MS = 1_000;

/**
 * A view ends when CEO mode is switched off, and it stays ended, cached for its idle time, if the
 * switch comes back on before that runs out. Once the machine says CEO mode is on again, this
 * subscribes afresh, at most once a second until it takes.
 */
export function useCeoViewResubscribes(
  view: { readonly failure: unknown; readonly refresh: () => void },
  modeOn: boolean,
): void {
  const ended = modeOn && isCeoModeOff(view.failure) ? view.failure : null;
  const { refresh } = view;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes again, a network call, once CEO mode is back on
  useEffect(() => {
    if (ended === null) return;
    const timer = setTimeout(refresh, RESUBSCRIBE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ended, refresh]);
}

export interface CeoModeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** The machine holds voice sessions (read aloud and voice). */
  readonly voice: boolean;
}

/**
 * One machine for CEO mode voice: whether it is connected now, and whether its last-known config
 * offers voice with CEO mode on (null before any config arrived).
 */
export function useCeoVoiceMachine(environmentId: EnvironmentId): {
  readonly connected: boolean;
  readonly voice: boolean | null;
} {
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const config = environment?.serverConfig ?? null;
  return {
    connected: environment?.connection.phase === "connected",
    voice:
      config === null
        ? null
        : config.environment.capabilities.ceoMode === true &&
          config.environment.capabilities.ceoVoice === true &&
          config.settings.ceoModeEnabled === true,
  };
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
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.label,
            voice: environment.serverConfig.environment.capabilities.ceoVoice === true,
          },
        ]
      : [],
  );
}
