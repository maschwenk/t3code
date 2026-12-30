import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as ComputerUse from "../../../computerUse/ComputerUse.ts";
import * as Driver from "../../../computerUse/Driver.ts";
import type { WorkerRequest } from "../../../computerUse/protocol.ts";
import * as DesktopTelemetryReceiver from "../../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as BrowserGoal from "../../../preview/BrowserGoal.ts";

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("computer-test"),
  requestNamespace: "claude-test",
  issuedAt: 1,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: ThreadId.make("thread-test"),
    providerSessionId: "claude-test",
    providerInstanceId: ProviderInstanceId.make("claude"),
  },
  client: undefined,
};
const client = McpSchema.McpServerClient.of({
  clientInfo: { name: "computer-test", version: "1" },
  clientId: 1,
  clientCapabilities: {},
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "computer-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9ZkAAAAASUVORK5CYII=";
const layerTest = (calls: WorkerRequest[], failingAction?: number) =>
  McpHttpServer.layerComputerTools.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      ComputerUse.layer.pipe(
        Layer.provide(
          Layer.succeed(
            BrowserGoal.GoalDecider,
            BrowserGoal.GoalDecider.of({ decide: () => Effect.die("unused") }),
          ),
        ),
        Layer.provide(
          Layer.succeed(Driver.Driver, {
            withSession: (effect) => effect,
            execute: (request) =>
              Effect.sync(() => {
                calls.push(request);
                if (
                  request.kind === "action" &&
                  calls.filter((call) => call.kind === "action").length === failingAction
                )
                  return { ok: false as const, code: "user_active" as const };
                return request.kind !== "snapshot"
                  ? { ok: true as const }
                  : {
                      ok: true as const,
                      snapshot: {
                        app: "Calculator",
                        pid: 42,
                        truncated: false,
                        elements: ["7", "8", "9", "Multiply"].map((name, index) => ({
                          ref: index + 1,
                          role: "button",
                          name,
                          value: null,
                          enabled: true,
                          editable: false,
                          actions: ["press"],
                          path: [0, index],
                          stableId: `private-id-${index}`,
                          bounds: { x: index * 30, y: 0, width: 30, height: 30 },
                          description: null,
                          states: [],
                          depth: 1,
                        })),
                        offscreen: 0,
                        frontmost: false,
                        ...(request.includeImage
                          ? {
                              image: {
                                data: png,
                                mimeType: "image/png" as const,
                                width: 1,
                                height: 1,
                                window: { id: 7, bounds: { x: 0, y: 0, width: 30, height: 30 } },
                              },
                            }
                          : {}),
                      },
                    };
              }),
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      ServerSettings.layerTest({
        enableAgentComputerAccess: true,
        enableComputerScreenCapture: true,
        computerUseAllowedApps: ["Calculator"],
      }),
    ),
    Layer.provide(DesktopTelemetryReceiver.layerTest()),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("exposes Claude tools with image content and session-bound action receipts", () => {
  const calls: WorkerRequest[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    expect(server.tools.map(({ tool }) => tool.name).toSorted()).toEqual([
      "computer_action",
      "computer_open",
      "computer_snapshot",
      "computer_status",
    ]);
    const shot = yield* server.callTool({
      name: "computer_snapshot",
      arguments: { app: "Calculator", includeImage: true },
    });
    expect(shot.isError).toBe(false);
    expect(shot.content.map((item) => item.type)).toEqual(["text", "image"]);
    const text = (shot.content[0] as { text: string }).text;
    // Tree paths and native identifiers stay on the server.
    expect(text).toContain('[1] button "7" {press}');
    expect(text).not.toContain("private-id");
    expect(text).not.toContain(png);
    const snapshotId = /snapshotId=([\w-]+)/.exec(text)![1];
    const args = {
      snapshotId,
      steps: [{ ref: 1, action: "click" }],
    };
    const result = yield* server.callTool({ name: "computer_action", arguments: args });
    expect(result.isError).toBe(false);
    const acted = (result.content[0] as { text: string }).text;
    expect(acted).toMatch(
      /^Completed 1 of 1 steps \(accessibility\)\.\n\nCalculator snapshotId=[\w-]+ \(4 elements; app is in the background\)\nNo changes since the snapshot you acted on\.$/,
    );
    const duplicate = yield* server.callTool({ name: "computer_action", arguments: args });
    expect(duplicate.isError).toBe(true);
    const full = yield* server.callTool({
      name: "computer_action",
      arguments: { ...args, snapshotId: /snapshotId=([\w-]+)/.exec(acted)![1], fullSnapshot: true },
    });
    expect((full.content[0] as { text: string }).text).toContain('[1] button "7" {press}');
    expect(calls.filter((call) => call.kind === "action")).toHaveLength(2);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(layerTest(calls)),
  );
});

it.effect("can replace filters in the action's only refresh and continue from its result", () => {
  const calls: WorkerRequest[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const shot = yield* server.callTool({
      name: "computer_snapshot",
      arguments: { app: "Calculator", roles: ["button"] },
    });
    const id = (result: typeof shot) =>
      /snapshotId=([\w-]+)/.exec((result.content[0] as { text: string }).text)![1];
    const steps = [{ action: "click", ref: 1 }];
    const result = yield* server.callTool({
      name: "computer_action",
      arguments: { snapshotId: id(shot), steps, after: { query: " 7 ", limit: 10 } },
    });
    expect(calls.map((call) => call.kind)).toEqual(["snapshot", "action", "snapshot"]);
    expect(calls.at(-1)).toMatchObject({ options: { query: "7", limit: 10, offset: 0 } });
    expect(calls.at(-1)).not.toHaveProperty("options.roles");
    expect((result.content[0] as { text: string }).text).toContain('[1] button "7" {press}');
    const next = yield* server.callTool({
      name: "computer_action",
      arguments: { snapshotId: id(result), steps },
    });
    expect(calls.at(-1)).toMatchObject({ options: { query: "7", limit: 10 } });
    expect((next.content[0] as { text: string }).text).toContain("No changes since");
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(layerTest(calls)),
  );
});

it.effect(
  "denies external callers, malformed input and revoked capture permission before native work",
  () => {
    const calls: WorkerRequest[] = [];
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const settings = yield* ServerSettings.ServerSettingsService;
      // Computer tools act as their calling thread, so outside clients are not offered them at all.
      const external = yield* server
        .callTool({ name: "computer_snapshot", arguments: { app: "Calculator" } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...invocation,
            thread: undefined,
          }),
          Effect.flip,
        );
      expect(external.message).toContain("Tool 'computer_snapshot' not found");
      const invalid = yield* server.callTool({ name: "computer_snapshot", arguments: { app: 42 } });
      expect(invalid.isError).toBe(true);
      yield* settings.updateSettings({ enableComputerScreenCapture: false });
      const denied = yield* server.callTool({
        name: "computer_snapshot",
        arguments: { app: "Calculator", includeImage: true },
      });
      expect(denied.isError).toBe(true);
      expect(calls).toHaveLength(0);
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(layerTest(calls)),
    );
  },
);

it.effect("tells the agent why a step stopped the batch, with the app as it is now", () => {
  const calls: WorkerRequest[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const shot = yield* server.callTool({
      name: "computer_snapshot",
      arguments: { app: "Calculator" },
    });
    const snapshotId = /snapshotId=([\w-]+)/.exec((shot.content[0] as { text: string }).text)![1];
    const result = yield* server.callTool({
      name: "computer_action",
      arguments: {
        snapshotId,
        steps: [
          { ref: 1, action: "click" },
          { ref: 2, action: "click", foreground: true },
        ],
      },
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain("Failed to encode");
    expect(text).toMatch(
      /^Completed 1 of 2 steps \(accessibility\)\.\nStep 2 stopped the batch: .+/,
    );
    expect(text).toContain("Calculator snapshotId=");
    expect(result.isError).toBe(false);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(layerTest(calls, 2)),
  );
});

it.effect("renders sequence progress and failed-click state in computer_action responses", () => {
  const sequenceLayer = (failSecondClick: boolean) => {
    const calls: WorkerRequest[] = [];
    let clicks = 0;
    const screens = [["Workspace"], ["General"], ["Done"]];
    const layer = McpHttpServer.layerComputerTools.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(
        ComputerUse.layer.pipe(
          Layer.provide(
            Layer.succeed(
              BrowserGoal.GoalDecider,
              BrowserGoal.GoalDecider.of({ decide: () => Effect.die("unused") }),
            ),
          ),
          Layer.provide(
            Layer.succeed(Driver.Driver, {
              withSession: (effect) => effect,
              execute: (request) =>
                Effect.sync(() => {
                  calls.push(request);
                  if (request.kind === "action") {
                    clicks++;
                    if (failSecondClick && clicks === 2) {
                      return { ok: false as const, code: "failed" as const };
                    }
                    return { ok: true as const, via: "accessibility" as const };
                  }
                  if (request.kind !== "snapshot") return { ok: true as const };
                  const names = screens[Math.min(clicks, screens.length - 1)]!;
                  return {
                    ok: true as const,
                    snapshot: {
                      app: "Settings",
                      pid: 42,
                      truncated: false,
                      offscreen: 0,
                      frontmost: false,
                      elements: names.map((name, index) => ({
                        ref: index + 1,
                        role: "button",
                        name,
                        value: null,
                        enabled: true,
                        editable: false,
                        actions: ["press"],
                        path: [0, index],
                        stableId: `btn-${name}`,
                        bounds: { x: index * 40, y: 0, width: 80, height: 30 },
                        description: null,
                        states: [],
                        depth: 1,
                      })),
                    },
                  };
                }),
            }),
          ),
        ),
      ),
      Layer.provideMerge(
        ServerSettings.layerTest({
          enableAgentComputerAccess: true,
          computerUseAllowedApps: ["Settings"],
        }),
      ),
      Layer.provide(DesktopTelemetryReceiver.layerTest()),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return { calls, layer };
  };

  return Effect.gen(function* () {
    const okRun = sequenceLayer(false);
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const shot = yield* server.callTool({
        name: "computer_snapshot",
        arguments: { app: "Settings" },
      });
      const snapshotId = /snapshotId=([\w-]+)/.exec((shot.content[0] as { text: string }).text)![1];

      const invalid = yield* server.callTool({
        name: "computer_action",
        arguments: {
          snapshotId,
          steps: [{ action: "sequence", buttons: ["Workspace"] }],
        },
      });
      expect(invalid.isError).toBe(true);
      expect(okRun.calls.filter((call) => call.kind === "action")).toHaveLength(0);

      const done = yield* server.callTool({
        name: "computer_action",
        arguments: {
          snapshotId,
          steps: [{ action: "sequence", buttons: ["Workspace", "General"], deny: ["Delete"] }],
        },
      });
      expect(done.isError).toBe(false);
      const text = (done.content[0] as { text: string }).text;
      expect(text).toContain("Completed 1 of 1 steps (sequence).");
      expect(text).toContain('Clicked: "Workspace" (accessibility) -> "General" (accessibility).');
      expect(text).toContain("Settings snapshotId=");
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(okRun.layer),
    );

    const failRun = sequenceLayer(true);
    yield* Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const shot = yield* server.callTool({
        name: "computer_snapshot",
        arguments: { app: "Settings" },
      });
      const snapshotId = /snapshotId=([\w-]+)/.exec((shot.content[0] as { text: string }).text)![1];
      const stopped = yield* server.callTool({
        name: "computer_action",
        arguments: {
          snapshotId,
          steps: [{ action: "sequence", buttons: ["Workspace", "General"] }],
        },
      });
      expect(stopped.isError).toBe(false);
      const text = (stopped.content[0] as { text: string }).text;
      expect(text).toContain("Completed 0 of 1 steps.");
      expect(text).toContain(
        'Sequence: stopped at button 2 of 2 ("General"; click attempted, result unknown; action_failed) after clicking 1 of 2 ("Workspace" (accessibility)):',
      );
      expect(text).toContain('Remaining: "General".');
      expect(text).toContain("Step 1 stopped the batch:");
      expect(text).toContain("Settings snapshotId=");
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provide(failRun.layer),
    );
  });
});
