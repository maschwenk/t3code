import type { DirectPushLiveActivityRegistrationRequest } from "@t3tools/contracts/directPush";
import type { RelayDeviceRegistrationRequest } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";

import * as RemoteEnvironmentAuthorization from "./authorization/service.ts";
import type { PreparedConnection } from "./connection/model.ts";
import * as ManagedRelay from "./relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./state/environmentHttpAuth.ts";

/** Registers this device for alerts the environment sends itself with its own APNs key. */
export const registerDirectPushDevice = Effect.fn("clientRuntime.directPush.registerDevice")(
  function* (prepared: PreparedConnection, payload: RelayDeviceRegistrationRequest) {
    return yield* executeAuthenticatedEnvironmentHttpRequest({
      group: "push",
      prepared,
      signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
      remoteAuthorization: yield* Effect.serviceOption(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
      ),
      method: "POST",
      url: (urls) => urls.registerDevice(),
      timeoutMs: 15_000,
      // The push token never follows a redirect to another host.
      requestInit: { redirect: "error" },
      request: ({ client, headers }) => client.registerDevice({ headers, payload }),
    });
  },
);

/** Hands the environment the push token of this device's Live Activity card, or null to clear it. */
export const registerDirectPushLiveActivity = Effect.fn(
  "clientRuntime.directPush.registerLiveActivity",
)(function* (prepared: PreparedConnection, payload: DirectPushLiveActivityRegistrationRequest) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    group: "push",
    prepared,
    signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
    method: "POST",
    url: (urls) => urls.registerLiveActivity(),
    timeoutMs: 15_000,
    requestInit: { redirect: "error" },
    request: ({ client, headers }) => client.registerLiveActivity({ headers, payload }),
  });
});

/** The environment's current threads, as a Live Activity card would show them. */
export const readDirectPushAgentActivity = Effect.fn("clientRuntime.directPush.agentActivity")(
  function* (prepared: PreparedConnection) {
    return yield* executeAuthenticatedEnvironmentHttpRequest({
      group: "push",
      prepared,
      signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
      remoteAuthorization: yield* Effect.serviceOption(
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
      ),
      method: "GET",
      url: (urls) => urls.agentActivity(),
      timeoutMs: 15_000,
      requestInit: { redirect: "error" },
      request: ({ client, headers }) => client.agentActivity({ headers }),
    });
  },
);
