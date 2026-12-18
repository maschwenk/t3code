import { useAtomValue } from "@effect/atom-react";
import { createFactoryAtoms } from "@t3tools/client-runtime/state/factory";
import type { EnvironmentId, FactorySettings } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const factory = createFactoryAtoms(connectionAtomRuntime);

export const FACTORY_PATH = "/factory";

/** Connected machines with Labs → Agent factory on, the primary one first. */
const factoryEnvironmentIdsAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  const serving = get(environmentSummaries.connectedEnvironmentIdsAtom).filter(
    (id) => configs.get(id)?.settings.factory.enabled === true,
  );
  const primary = get(primaryEnvironmentIdAtom);
  return primary !== null && serving.includes(primary)
    ? [primary, ...serving.filter((id) => id !== primary)]
    : serving;
}).pipe(
  Atom.withEquality(
    (a: ReadonlyArray<EnvironmentId>, b: ReadonlyArray<EnvironmentId>) =>
      a.length === b.length && a.every((id, index) => id === b[index]),
  ),
);

export function useFactoryEnvironmentIds(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(factoryEnvironmentIdsAtom);
}

/** The machine the page opens on: the primary one when its factory is on, else the first one. */
export function useFactoryEnvironmentId(): EnvironmentId | null {
  return useAtomValue(factoryEnvironmentIdsAtom, (ids) => ids[0] ?? null);
}

export function useFactorySettings(environmentId: EnvironmentId): FactorySettings | null {
  return useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.settings.factory ?? null,
  );
}
