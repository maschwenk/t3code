import { useAtomValue } from "@effect/atom-react";
import { createFactoryAtoms } from "@t3tools/client-runtime/state/factory";
import type { EnvironmentId, FactorySettings } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const factory = createFactoryAtoms(connectionAtomRuntime);

export const FACTORY_PATH = "/factory";

const factoryEnvironmentIdAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  const serving = get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (id) => configs.get(id)?.settings.factory.enabled === true,
  );
  const primary = get(primaryEnvironmentIdAtom);
  return primary !== null && serving.includes(primary) ? primary : (serving[0] ?? null);
});

/**
 * The machine the factory page shows: the primary one when its Labs switch is on, else the first
 * connected one with it on. Null hides the page's entries.
 */
export function useFactoryEnvironmentId(): EnvironmentId | null {
  return useAtomValue(factoryEnvironmentIdAtom);
}

export function useFactorySettings(environmentId: EnvironmentId): FactorySettings | null {
  return useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.settings.factory ?? null,
  );
}
