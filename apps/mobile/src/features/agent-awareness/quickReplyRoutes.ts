import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { environmentSession, sessionHasScope } from "../../state/session";

export interface QuickReplyRoute {
  readonly baseUrl: string;
  readonly token: string;
}

interface T3QuickRepliesModule {
  setRoutes(routes: Record<string, QuickReplyRoute>): void;
}

const native =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<T3QuickRepliesModule>("T3QuickReplies")
    : null;

/**
 * Computers a notification button may answer: connected ones whose session can send messages,
 * reached with a bearer token. Relay connections sign every request with a fresh proof, which
 * native code can't make, so their alerts keep only the tap that opens the thread.
 */
export function quickReplyRoutes(
  connections: ReadonlyMap<EnvironmentId, PreparedConnection>,
): Record<string, QuickReplyRoute> {
  const routes: Record<string, QuickReplyRoute> = {};
  for (const [environmentId, prepared] of connections) {
    if (prepared.httpAuthorization?._tag !== "Bearer") continue;
    routes[environmentId] = {
      baseUrl: prepared.httpBaseUrl,
      token: prepared.httpAuthorization.token,
    };
  }
  return routes;
}

export const quickReplyConnectionsAtom = Atom.make((get) => {
  const connections = new Map<EnvironmentId, PreparedConnection>();
  for (const environmentId of get(connectedEnvironmentIdsAtom)) {
    if (
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
    ) {
      continue;
    }
    const prepared = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    if (prepared !== null) connections.set(environmentId, prepared);
  }
  return connections;
});

let savedSignature: string | undefined;

/** Hands native code the routes a quick-reply tap needs. Unchanged routes are not rewritten. */
export function saveQuickReplyRoutes(
  connections: ReadonlyMap<EnvironmentId, PreparedConnection>,
): void {
  if (native === null) return;
  const routes = quickReplyRoutes(connections);
  const signature = JSON.stringify(routes);
  if (Object.keys(routes).length === 0 || signature === savedSignature) return;
  savedSignature = signature;
  native.setRoutes(routes);
}
