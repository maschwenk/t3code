import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  FactoryProjectId,
  type FactoryRole,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../config.ts";
import { Factory } from "../factory/Factory.ts";
import * as FactoryLive from "../factory/FactoryLive.ts";
import * as FactoryStore from "../factory/FactoryStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const flash: ModelSelection = {
  instanceId: ProviderInstanceId.make("gateway"),
  model: "deepseek-v4.1-flash",
};
const LEAD = ThreadId.make("thread:lead");
const WORKER = ThreadId.make("thread:worker");
const STRANGER = ThreadId.make("thread:stranger");

const scope = (
  threadId: ThreadId,
  roles: ReadonlyArray<FactoryRole>,
  factory = true,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-factory-test"),
  requestNamespace: `provider-session-${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider-session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(),
  issuedAt: 1,
  factory,
  factoryRoles: new Set(roles),
});

const initialize = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
} as const;

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: initialize.clientInfo,
  protocolVersion: initialize.protocolVersion,
  initializePayload: initialize,
  getClient: Effect.die("unused"),
});

const layerFactory = FactoryLive.layer.pipe(
  Layer.provideMerge(FactoryStore.layer),
  Layer.provide(
    ServerSettings.ServerSettingsService.layerTest({
      factory: { enabled: true, workerModel: flash },
    }),
  ),
  Layer.provide(NodeCrypto.layerSecureRandom),
  Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const layerTest = McpHttpServer.layerFactoryToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(layerFactory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-factory-test-" })),
  Layer.provide(NodeServices.layer),
);

const call = (
  as: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, as),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const text = (result: { readonly content: ReadonlyArray<{ readonly type: string }> }) =>
  result.content
    .flatMap((entry) => ("text" in entry && typeof entry.text === "string" ? [entry.text] : []))
    .join("\n");

/** Tool names a thread with `as` is offered, as `tools/list` filters them. */
const offered = (as: McpInvocationContext.McpInvocationScope) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) =>
      Effect.sync(() =>
        server.tools
          .filter(({ annotations }) => {
            const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
            return enabledWhen === undefined || enabledWhen(initialize);
          })
          .map(({ tool }) => tool.name)
          .toSorted(),
      ),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, as),
  );

/** A running project led by `LEAD` whose one task `WORKER` is working on. */
const workerOnTask = Effect.gen(function* () {
  const factory = yield* Factory;
  const project = yield* factory.createProject({
    document: { kind: "file", location: "/docs/design.md" },
    projectId: ProjectId.make("project:repo"),
  });
  yield* factory.setLeadThread(project.id, LEAD);
  const proposed = yield* factory.proposeTasks(
    { threadId: LEAD },
    {
      tasks: [{ key: "a", title: "Do A", kind: "feature", complexity: "normal", brief: "A" }],
    },
  );
  const taskId = proposed.tasks[0]?.id;
  if (proposed.askId === null || taskId === undefined) return yield* Effect.die("no split");
  yield* factory.answerAsk({ askId: proposed.askId, optionKey: "start" });
  yield* factory.startAttempt(taskId, { threadId: WORKER, model: flash });
  return taskId;
});

describe("factory tools", () => {
  it.effect(
    "offers each role its tools, starting a project and the friction tools to every thread, and none while off",
    () =>
      Effect.gen(function* () {
        const everyThread = ["factory_start_project", "list_friction_reports", "report_friction"];
        expect(yield* offered(scope(STRANGER, []))).toEqual(everyThread);
        expect(yield* offered(scope(WORKER, ["worker"]))).toEqual(
          [
            ...everyThread,
            "factory_ask",
            "factory_progress",
            "factory_status",
            "factory_submit",
          ].toSorted(),
        );
        expect(yield* offered(scope(LEAD, ["lead"]))).toEqual(
          [
            ...everyThread,
            "factory_answer",
            "factory_escalate",
            "factory_propose_tasks",
            "factory_set_task_state",
            "factory_status",
          ].toSorted(),
        );
        expect(yield* offered(scope(WORKER, ["worker"], false))).toEqual([]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a role tool to a thread without the role, even when it calls by name", () =>
    Effect.gen(function* () {
      const taskId = yield* workerOnTask;
      const submit = {
        pullRequestUrl: "https://example.test/pr/1",
        headSha: "abc123",
        summary: "Did A.",
      };
      // A thread is never offered the tool, but a direct call must still be refused.
      const stranger = yield* call(scope(STRANGER, ["worker"]), "factory_submit", submit);
      expect(stranger.isError).toBe(true);
      expect(text(stranger)).toContain("factory worker");
      // A tool the thread is not offered is not found at all.
      const hidden = yield* Effect.exit(
        call(scope(LEAD, ["lead"]), "factory_verdict", {
          verdict: "approve",
          reasons: "Looks fine to me.",
        }),
      );
      expect(Exit.isFailure(hidden)).toBe(true);

      const worker = yield* call(scope(WORKER, ["worker"]), "factory_submit", submit);
      expect(worker.isError).toBe(false);
      expect(worker.structuredContent).toMatchObject({
        task: { id: taskId, state: "awaiting_checks" },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("starts a project in the calling thread's project, waiting on its split", () =>
    Effect.gen(function* () {
      const started = yield* call(scope(STRANGER, []), "factory_start_project", {
        document: { kind: "file", location: "/docs/checkout-redesign.md" },
      });
      expect(started.isError).toBe(false);
      const { id } = started.structuredContent as { id: string };
      const project = yield* (yield* Factory).getProject(FactoryProjectId.make(id));
      expect([project.title, project.state, project.projectId]).toEqual([
        "checkout-redesign",
        "splitting",
        McpToolAccessTestkit.liveThreadShell(STRANGER).projectId,
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("files a friction report from a thread and reads it back with the list tool", () =>
    Effect.gen(function* () {
      const taskId = yield* workerOnTask;
      const filed = yield* call(scope(WORKER, ["worker"]), "report_friction", {
        description: "The brief named a file that does not exist.",
        category: "instructions",
      });
      expect(filed.isError).toBe(false);
      const outside = yield* call(scope(STRANGER, []), "report_friction", {
        description: "Waited ten minutes for checks.",
      });
      expect(outside.isError).toBe(false);

      const listed = yield* call(scope(STRANGER, []), "list_friction_reports", {
        // Tests run on the test clock, which starts at the epoch.
        since: "1970-01-01T00:00:00.000Z",
      });
      expect(listed.isError).toBe(false);
      const { reports } = listed.structuredContent as {
        reports: ReadonlyArray<Record<string, unknown>>;
      };
      expect(
        reports.map((report) => [
          report.description,
          report.category,
          report.threadId,
          report.factoryTaskId,
          report.model,
        ]),
      ).toEqual([
        ["Waited ten minutes for checks.", null, STRANGER, null, "gpt-5"],
        ["The brief named a file that does not exist.", "instructions", WORKER, taskId, "gpt-5"],
      ]);
    }).pipe(Effect.provide(layerTest)),
  );
});
