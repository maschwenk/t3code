import { type CeoFleetStats, type CeoLine, WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** What one environment's CEO mode last sent: the line and the fleet arrive as separate items. */
export interface CeoModeView {
  readonly line: CeoLine | null;
  readonly fleet: CeoFleetStats | null;
}

const NOTHING_YET: CeoModeView = { line: null, fleet: null };

/**
 * CEO mode's stream and its card calls. Readers of `live` share one `ceo.subscribe`, which
 * ends with `CeoModeError` when the Labs switch is turned off; it is dropped as soon as nothing
 * reads it, so turning the switch back on starts a fresh one.
 */
export function createCeoModeAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:ceo:live",
      tag: WS_METHODS.ceoSubscribe,
      idleTtlMs: 0,
      transform: (stream) =>
        stream.pipe(
          Stream.mapAccum(
            () => NOTHING_YET,
            (view, item) => {
              const next: CeoModeView =
                item.kind === "line"
                  ? { ...view, line: item.line }
                  : { ...view, fleet: item.fleet };
              return [next, [next]] as const;
            },
          ),
        ),
    }),
    act: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ceo:act",
      tag: WS_METHODS.ceoAct,
    }),
    factoryAct: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ceo:factory-act",
      tag: WS_METHODS.ceoFactoryAct,
    }),
    undo: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ceo:undo",
      tag: WS_METHODS.ceoUndo,
    }),
  };
}
