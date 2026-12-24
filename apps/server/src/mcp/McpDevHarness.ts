import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { deriveAuthClientMetadata } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";

/** The provider instance id the harness acts as; the agent cursor labels it "Dev harness". */
const DEV_HARNESS_ID = "dev-harness";

/** Preview tools act as a real thread, so the harness names one it started. */
const DEV_HARNESS_THREAD_HEADER = "x-t3-dev-harness-thread";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1"]);
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip"];

const devHarnessScope = (
  environmentId: EnvironmentId,
  sessionId: string,
  issuedAt: number,
  threadId: string,
): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId,
  requestNamespace: `${DEV_HARNESS_ID}:${sessionId}`,
  thread: {
    threadId: ThreadId.make(threadId),
    providerSessionId: sessionId,
    providerInstanceId: ProviderInstanceId.make(DEV_HARNESS_ID),
    devHarness: true,
  },
  client: undefined,
  // Computer use is reached through the orchestration capability.
  capabilities: new Set(["orchestration", "preview"]),
  issuedAt,
});

/**
 * Dev servers only: lets `scripts/computer-use-dev.ts` drive computer use and preview tabs over
 * `/mcp` with an admin environment token. Loopback only: a proxy such as `tailscale serve` adds
 * forwarding headers and is refused. Each environment session is its own caller, so its
 * snapshot receipts carry over.
 */
export const makeResolve = Effect.gen(function* () {
  // Optional so upstream's transport tests, which build the middleware without them, need no harness wiring.
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const environmentAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  if (
    Option.isNone(config) ||
    config.value.devUrl === undefined ||
    Option.isNone(environmentAuth) ||
    Option.isNone(environment)
  ) {
    return (_request: HttpServerRequest.HttpServerRequest) =>
      Effect.succeed<McpInvocationContext.McpThreadInvocationScope | undefined>(undefined);
  }
  const auth = environmentAuth.value;
  const environmentId = yield* environment.value.getEnvironmentId;
  return Effect.fn("McpDevHarness.resolve")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const address = deriveAuthClientMetadata({ request }).ipAddress;
    if (
      address === undefined ||
      !LOOPBACK_ADDRESSES.has(address) ||
      FORWARDING_HEADERS.some((header) => request.headers[header] !== undefined)
    ) {
      return undefined;
    }
    const session = yield* auth
      .authenticateHttpRequest(request)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!session?.scopes.includes(AuthAccessWriteScope)) return undefined;
    return devHarnessScope(
      environmentId,
      session.sessionId,
      yield* Clock.currentTimeMillis,
      request.headers[DEV_HARNESS_THREAD_HEADER] || DEV_HARNESS_ID,
    );
  });
});
