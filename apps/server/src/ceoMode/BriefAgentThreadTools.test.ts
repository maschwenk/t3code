import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BriefAgent from "./BriefAgent.ts";

const environmentId = EnvironmentId.make("environment-brief-tools-test");
const threadId = ThreadId.make("thread-brief-tools-test");

const layerAuth = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
  Layer.provideMerge(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-brief-tools-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// The thread tools the writer could reach. Handlers that write are never run: a read-only
// session is refused before they start, so their services are empty.
const layerThreadTools = McpHttpServer.layerMcpTransport(
  Layer.mergeAll(McpHttpServer.layerOrchestratorToolkit, McpHttpServer.layerThreadToolkit),
).pipe(
  Layer.provide(McpOAuth.layerMcpClientAuthenticator),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-brief-tools-test-" })),
  Layer.provide(
    Layer.mock(ThreadSearch.ThreadSearch)({
      searchThreads: () => Effect.succeed({ matches: [] }),
    }),
  ),
  Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
  Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
  Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
  Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
  Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
  Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ThreadHandoff.ThreadHandoff)({}),
      Layer.mock(HandoffImport.HandoffImport)({}),
    ),
  ),
);

interface ToolResult {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly text: string }>;
}

const refusalCode = (result: ToolResult | undefined) => {
  const text = result?.isError === true ? result.content?.[0]?.text : undefined;
  return text === undefined ? undefined : (JSON.parse(text) as { readonly code?: string }).code;
};

it.effect(
  "the brief writer's session can search threads, is refused sending, settling and snoozing, and ends by itself after 15 minutes",
  () =>
    Effect.gen(function* () {
      yield* HttpRouter.serve(layerThreadTools, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const post = (authorization: string, body: string, sessionId?: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            authorization,
            ...(sessionId === undefined
              ? {}
              : { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }),
          },
          body: HttpBody.text(body, "application/json"),
        });
      const initialize = (authorization: string) =>
        post(
          authorization,
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"brief-writer-test","version":"1.0.0"}}}`,
        );
      const callTool = (authorization: string, name: string, args: Record<string, unknown>) =>
        Effect.gen(function* () {
          const session = (yield* initialize(authorization)).headers["mcp-session-id"];
          const response = yield* post(
            authorization,
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name, arguments: args },
            }),
            session,
          );
          const text = yield* response.text;
          const messages = text.startsWith("data:")
            ? text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
            : [JSON.parse(text) as { readonly id?: number }];
          const reply = messages.find((message) => message.id === 2) as
            | { readonly result?: ToolResult }
            | undefined;
          return reply?.result;
        });

      const tools = yield* BriefAgent.BriefThreadTools;
      const authorization = yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* tools.open(threadId);
          expect(session.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

          const search = yield* callTool(session.authorization, "t3_thread_search", {
            query: "upload retries",
          });
          expect(search?.isError).toBe(false);

          const writes: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
            ["t3_thread_send", { threadId, message: "Merge the pull request." }],
            ["t3_thread_organize", { threadId, action: "settle" }],
            [
              "t3_thread_organize",
              { threadId, action: "snooze", snoozedUntil: "2026-12-12T13:00:00.000Z" },
            ],
          ];
          for (const [name, args] of writes) {
            const refused = yield* callTool(session.authorization, name, args);
            expect
              .soft(refusalCode(refused), `${name} ${JSON.stringify(args)}`)
              .toBe("capability_denied");
          }
          return session.authorization;
        }),
      );
      // The write is over, so its session no longer works.
      expect((yield* initialize(authorization)).status).toBe(401);

      // A server that stops mid-write never revokes the session, so it must end by itself.
      const unrevoked = yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* tools.open(threadId);
          yield* TestClock.adjust("14 minutes");
          const before = (yield* initialize(session.authorization)).status;
          yield* TestClock.adjust("2 minutes");
          const after = (yield* initialize(session.authorization)).status;
          return { before, after };
        }),
      );
      expect(unrevoked).toEqual({ before: 200, after: 401 });
    }).pipe(
      Effect.provide(
        BriefAgent.layerThreadTools.pipe(
          Layer.provideMerge(layerAuth),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      ),
    ),
);
