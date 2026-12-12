import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ThreadIcon,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ThreadMetadataMcpService from "../mcp/ThreadMetadataMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as ThreadIconWorker from "./ThreadIconWorker.ts";

describe("threadsDueForIcon", () => {
  const nowMs = Date.parse("2026-12-12T12:00:00.000Z");
  const minutesAgo = (minutes: number) => DateTime.makeUnsafe(nowMs - minutes * 60_000);
  const shell = (
    id: string,
    overrides: Partial<Parameters<typeof ThreadIconWorker.threadsDueForIcon>[0][number]> = {},
  ): Parameters<typeof ThreadIconWorker.threadsDueForIcon>[0][number] => ({
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: `Work on ${id}`,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    titleRegeneration: null,
    icon: null,
    iconSetBy: null,
    createdAt: minutesAgo(10),
    ...overrides,
  });
  const due = (
    threads: ReadonlyArray<Parameters<typeof ThreadIconWorker.threadsDueForIcon>[0][number]>,
    failed?: ReadonlyMap<ThreadId, number>,
  ) => ThreadIconWorker.threadsDueForIcon(threads, nowMs, failed).map((thread) => thread.id);

  it("picks for open, titled threads nobody gave an icon, newest first", () => {
    assert.deepEqual(
      due([
        shell("older", { createdAt: minutesAgo(60) }),
        shell("newer", { createdAt: minutesAgo(1) }),
      ]),
      [ThreadId.make("newer"), ThreadId.make("older")],
    );
  });

  it("leaves settled, archived, subagent and side-chat threads, and untitled ones, alone", () => {
    const child = (relationshipToParent: "subagent" | null, sideChat?: boolean) => ({
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent,
      rootThreadId: ThreadId.make("parent"),
      ...(sideChat === undefined ? {} : { sideChat }),
    });
    assert.deepEqual(
      due([
        shell("settled", { settledOverride: "settled" }),
        shell("archived", { archivedAt: minutesAgo(1) }),
        shell("subagent", { lineage: child("subagent") }),
        shell("side-chat", { lineage: child(null, true) }),
        shell("new-thread", { title: "New thread" }),
        shell("titling", {
          titleRegeneration: { requestId: CommandId.make("title"), startedAt: minutesAgo(0) },
        }),
        shell("open"),
      ]),
      [ThreadId.make("open")],
    );
  });

  it("never replaces or refills an icon an agent set or cleared", () => {
    assert.deepEqual(
      due([
        shell("agent-set", {
          icon: { kind: "emoji", value: "🚀" },
          iconSetBy: "agent",
        }),
        shell("agent-cleared", { icon: null, iconSetBy: "agent" }),
      ]),
      [],
    );
  });

  it("waits half an hour before trying a thread whose pick failed", () => {
    const threads = [shell("failed")];
    assert.deepEqual(due(threads, new Map([[ThreadId.make("failed"), nowMs - 60_000]])), []);
    assert.deepEqual(due(threads, new Map([[ThreadId.make("failed"), nowMs - 31 * 60_000]])), [
      ThreadId.make("failed"),
    ]);
  });
});

const projectId = ProjectId.make("project:thread-icons");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in thread icon tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

function makeLayer(mode: "icons" | "emoji" = "icons") {
  const asked: Array<{ readonly title: string; readonly candidates: ReadonlyArray<string> }> = [];
  // Runs while the model "answers", as a user changing settings mid-pick would.
  const hooks: { duringAsk: Effect.Effect<void> } = { duringAsk: Effect.void };
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerServerSettings = ServerSettings.layerTest({ threadIcons: mode });
  // The model takes the first glyph it is offered, so repeats would show if the worker
  // offered a glyph another thread already uses.
  const layerTextGeneration = Layer.mock(TextGeneration.TextGeneration)({
    pickThreadIcon: (input) => {
      asked.push({ title: input.title, candidates: input.candidates });
      return hooks.duringAsk.pipe(
        Effect.as({ icon: input.mode === "emoji" ? "🚀" : (input.candidates[0] ?? "") }),
      );
    },
  });
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-icons" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, textGeneration: layerTextGeneration },
  );
  return {
    asked,
    hooks,
    layer: Layer.mergeAll(
      ThreadManagement.layer.pipe(
        Layer.provide(layerOrchestrator),
        Layer.provide(layerServerSettings),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      ),
      ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
      layerServerSettings,
      layerTextGeneration,
    ),
  };
}

const seedProject = Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
  projects.apply({
    sequence: 0,
    eventId: EventId.make(`seed:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: "1970-01-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Thread icons",
      workspaceRoot: "/repo",
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z",
    },
  }),
);

const startThread = (
  threadId: ThreadId,
  title: string,
  options: { readonly message?: boolean } = {},
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    if (options.message === false) return;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`message:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}`),
      text: title,
      attachments: [],
      modelSelection,
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });

const setIcon = (threadId: ThreadId, icon: ThreadIcon | null, setBy: "auto" | "agent") =>
  Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
    threads.dispatch({
      type: "thread.icon.set",
      commandId: CommandId.make(`icon:${threadId}:${setBy}:${icon?.value ?? "none"}`),
      threadId,
      icon,
      setBy,
    }),
  );

const iconOf = (threadId: ThreadId) =>
  Effect.flatMap(ThreadManagement.ThreadManagementService, (threads) =>
    threads.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.icon ?? null)),
  );

it.effect(
  "gives open threads different icons and leaves settled and agent-set threads alone",
  () => {
    const harness = makeLayer();
    return Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const database = ThreadId.make("thread:icons:database");
      const login = ThreadId.make("thread:icons:login");
      const settled = ThreadId.make("thread:icons:settled");
      const agentSet = ThreadId.make("thread:icons:agent-set");
      yield* seedProject;
      yield* startThread(database, "Speed up the database migration");
      yield* startThread(login, "Speed up the database login check");
      // A run would block settling, so this one never gets a message.
      yield* startThread(settled, "Old database work", { message: false });
      yield* threads.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle:${settled}`),
        threadId: settled,
      });
      yield* startThread(agentSet, "Agent chose an icon");
      const agentIcon: ThreadIcon = { kind: "emoji", value: "🦊" };
      yield* setIcon(agentSet, agentIcon, "agent");

      const pass = yield* ThreadIconWorker.makePickPass;
      assert.equal(yield* pass(), true);

      const databaseIcon = yield* iconOf(database);
      const loginIcon = yield* iconOf(login);
      assert.equal(databaseIcon?.kind, "phosphor");
      assert.equal(loginIcon?.kind, "phosphor");
      // Both titles match "database" first; the second pick is offered something else.
      assert.notEqual(databaseIcon?.value, loginIcon?.value);
      assert.equal(yield* iconOf(settled), null);
      assert.deepEqual(yield* iconOf(agentSet), agentIcon);
      assert.deepEqual(harness.asked.map(({ title }) => title).toSorted(), [
        "Speed up the database login check",
        "Speed up the database migration",
      ]);

      // A later pass has nothing to do, and auto-pick can't overwrite an agent's icon.
      assert.equal(yield* pass(), false);
      assert.equal(harness.asked.length, 2);
      const overwrite = yield* setIcon(agentSet, { kind: "emoji", value: "🐛" }, "auto").pipe(
        Effect.exit,
      );
      assert.equal(overwrite._tag, "Failure");
      assert.deepEqual(yield* iconOf(agentSet), agentIcon);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect("picks nothing while thread icons are off", () => {
  const harness = makeLayer();
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const thread = ThreadId.make("thread:icons:off");
    yield* seedProject;
    yield* startThread(thread, "Write the release notes");
    yield* settings.updateSettings({ threadIcons: "off" });

    const pass = yield* ThreadIconWorker.makePickPass;
    yield* pass();
    assert.equal(yield* iconOf(thread), null);
    assert.deepEqual(harness.asked, []);
  }).pipe(Effect.provide(harness.layer));
});

const agentScope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-icons"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "test-agent",
  thread: undefined,
  client: undefined,
};

it.effect("lets an agent set and clear an icon, and refuses names clients can't draw", () => {
  const harness = makeLayer();
  return Effect.gen(function* () {
    const metadata = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
    const thread = ThreadId.make("thread:icons:mcp");
    yield* seedProject;
    yield* startThread(thread, "Ship the release");
    const update = (icon: ThreadIcon | null, clientRequestId: string, force?: boolean) =>
      metadata
        .update(agentScope, {
          threadId: thread,
          action: "set_icon",
          icon,
          clientRequestId,
          ...(force === undefined ? {} : { force }),
        })
        .pipe(Effect.result);

    const set = yield* update({ kind: "phosphor", value: "rocket-launch", color: "blue" }, "set");
    assert.deepEqual(set._tag === "Success" ? set.success.icon : set, {
      kind: "phosphor",
      value: "rocket-launch",
      color: "blue",
    });

    const unknown = yield* update({ kind: "phosphor", value: "not-a-glyph", color: "blue" }, "bad");
    assert.equal(unknown._tag, "Failure");
    assert.deepEqual(yield* iconOf(thread), {
      kind: "phosphor",
      value: "rocket-launch",
      color: "blue",
    });

    const cleared = yield* update(null, "clear");
    assert.equal(cleared._tag === "Success" ? cleared.success.icon : cleared, null);
    // An agent's clear sticks: auto-pick doesn't refill it.
    const pass = yield* ThreadIconWorker.makePickPass;
    yield* pass();
    assert.equal(yield* iconOf(thread), null);
  }).pipe(
    Effect.provide(
      ThreadMetadataMcpService.layer.pipe(
        Layer.provideMerge(harness.layer),
        Layer.provide(
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      ),
    ),
  );
});

it.effect("drops a pick when icons switch style mid-pick, and picks again in the new style", () => {
  const harness = makeLayer();
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const thread = ThreadId.make("thread:icons:switch");
    yield* seedProject;
    yield* startThread(thread, "Tidy the onboarding copy");
    harness.hooks.duringAsk = settings
      .updateSettings({ threadIcons: "emoji" })
      .pipe(Effect.asVoid, Effect.orDie);

    const pass = yield* ThreadIconWorker.makePickPass;
    yield* pass();
    assert.equal(yield* iconOf(thread), null);

    harness.hooks.duringAsk = Effect.void;
    yield* pass();
    assert.deepEqual(yield* iconOf(thread), { kind: "emoji", value: "🚀" });
  }).pipe(Effect.provide(harness.layer));
});
