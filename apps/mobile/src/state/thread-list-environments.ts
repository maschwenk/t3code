import { createThreadListEnvironmentsAtom as createSharedEnvironments } from "@t3tools/client-runtime/state/thread-list-environments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

export type { ThreadListProvider } from "@t3tools/client-runtime/state/thread-list-environments";

export function createThreadListEnvironmentsAtom(
  ...[configsAtom, connectedEnvironmentIdsAtom]: Parameters<typeof createSharedEnvironments>
) {
  const shared = createSharedEnvironments(configsAtom, connectedEnvironmentIdsAtom);
  let previous: ReadonlySet<EnvironmentId> = new Set();
  const autoRename = Atom.make((get) => {
    const ids = new Set<EnvironmentId>();
    for (const [id, config] of get(configsAtom)) {
      if (config.environment.capabilities.threadAutoRenameOptOut === true) ids.add(id);
    }
    if (previous.size === ids.size && [...ids].every((id) => previous.has(id))) return previous;
    previous = ids;
    return ids;
  });
  return Atom.make((get) => ({
    ...get(shared),
    autoRenameOptOutEnvironmentIds: get(autoRename),
  })).pipe(Atom.withLabel("mobile-thread-list-environments"));
}
