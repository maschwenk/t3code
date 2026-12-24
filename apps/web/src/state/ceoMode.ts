import { useAtomValue } from "@effect/atom-react";
import { createCeoModeAtoms } from "@t3tools/client-runtime/state/ceo-mode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations, environmentSummaries } from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";

export const ceoMode = createCeoModeAtoms(connectionAtomRuntime);

export const CEO_MODE_PATH = "/ceo";

export const ceoEnvironmentIdAtom = Atom.make((get) => {
  const configs = get(environmentPresentations.serverConfigsAtom);
  const serving = get(environmentSummaries.connectedEnvironmentIdsAtom).filter((id) => {
    const config = configs.get(id);
    return (
      config?.environment.capabilities.ceoMode === true && config.settings.ceoModeEnabled === true
    );
  });
  const primary = get(primaryEnvironmentIdAtom);
  return primary !== null && serving.includes(primary) ? primary : (serving[0] ?? null);
});

/**
 * The machine CEO mode walks: the primary one when it serves CEO mode with its Labs switch on,
 * else the first connected one that does. Null hides CEO mode everywhere.
 */
export function useCeoEnvironmentId(): EnvironmentId | null {
  return useAtomValue(ceoEnvironmentIdAtom);
}

/** Whether the machine relays CEO mode's voice; read aloud and voice are hidden where not. */
export function useCeoVoiceAvailable(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.ceoVoice === true,
  );
}
