import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as BrowserGoal from "../preview/BrowserGoal.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ComputerUse from "./ComputerUse.ts";
import * as Driver from "./Driver.ts";
import type {
  ComputerStep,
  ComputerUseError,
  ElementTarget,
  NativeSnapshot,
  WorkerRequest,
  WorkerResponse,
} from "./protocol.ts";
import { SEQUENCE_VIEW } from "./sequence.ts";

const button = (name: string, ref = 1, more: Partial<ElementTarget> = {}): ElementTarget => ({
  ref,
  role: "button",
  name,
  value: null,
  enabled: true,
  editable: false,
  actions: ["press"],
  path: [0, ref - 1],
  stableId: `btn:${name}:${ref}`,
  bounds: { x: ref * 40, y: 20, width: 80, height: 30 },
  description: null,
  states: [],
  depth: 1,
  ...more,
});

const label = (name: string, ref = 90): ElementTarget => ({
  ...button(name, ref),
  role: "static_text",
  actions: [],
  stableId: null,
});

const snapshotOf = (
  elements: readonly ElementTarget[],
  more: Partial<NativeSnapshot> = {},
): NativeSnapshot => ({
  app: "Settings",
  pid: 42,
  truncated: false,
  offscreen: 0,
  frontmost: false,
  elements: elements.map((element, index) => ({ ...element, ref: index + 1 })),
  ...more,
});

const code = <A>(effect: Effect.Effect<A, ComputerUseError>) =>
  effect.pipe(Effect.match({ onSuccess: () => "success", onFailure: (error) => error.code }));

const unusedDecider = Layer.succeed(
  BrowserGoal.GoalDecider,
  BrowserGoal.GoalDecider.of({ decide: () => Effect.die("unused") }),
);

const makeLayer = (
  execute: (
    request: WorkerRequest,
    settings: ServerSettings.ServerSettingsService["Service"],
  ) => Effect.Effect<WorkerResponse, ComputerUseError>,
  desktopOverrides: Partial<DesktopTelemetryReceiver.DesktopTelemetryReceiver["Service"]> = {},
) =>
  ComputerUse.layer.pipe(
    Layer.provide(unusedDecider),
    Layer.provide(
      Layer.effect(
        Driver.Driver,
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          return {
            withSession: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
            execute: (request: WorkerRequest) => execute(request, settings),
          };
        }),
      ),
    ),
    Layer.provide(DesktopTelemetryReceiver.layerTest(desktopOverrides)),
    Layer.provideMerge(
      ServerSettings.layerTest({
        enableAgentComputerAccess: true,
        computerUseAllowedApps: ["Settings", "Notes"],
      }),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const workspace = button("Workspace", 1);
const general = button("General", 2);
const archive = button("Archive", 3);
const deleteButton = button("Delete", 4);

it("plans a valid sequence step when the first button is unique in the caller snapshot", () => {
  const planned = ComputerUse.planStep([workspace, label("Workspace", 10)], undefined, {
    action: "sequence",
    buttons: ["Workspace", "General", "Archive"],
    deny: ["Delete"],
  });
  expect(planned).toEqual({
    sequence: {
      buttons: ["Workspace", "General", "Archive"],
      deny: ["Delete"],
    },
  });
});

it.each<[string, readonly ElementTarget[], ComputerStep, ComputerUseError["code"]]>([
  ["missing buttons", [workspace], { action: "sequence" }, "invalid_input"],
  [
    "fewer than 2 buttons",
    [workspace],
    { action: "sequence", buttons: ["Workspace"] },
    "invalid_input",
  ],
  [
    "more than 8 buttons",
    [workspace],
    {
      action: "sequence",
      buttons: ["Workspace", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B9"],
    },
    "invalid_input",
  ],
  [
    "empty button name",
    [workspace],
    { action: "sequence", buttons: ["Workspace", ""] },
    "invalid_input",
  ],
  [
    "whitespace button name",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "   "] },
    "invalid_input",
  ],
  [
    "duplicate button names",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "Workspace"] },
    "invalid_input",
  ],
  [
    "blank deny entry",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "General"], deny: [" "] },
    "invalid_input",
  ],
  [
    "goal field on sequence",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "General"], goal: "Open General" },
    "invalid_input",
  ],
  [
    "maxSteps field on sequence",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "General"], maxSteps: 3 },
    "invalid_input",
  ],
  [
    "minConfidence field on sequence",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "General"], minConfidence: 0.7 },
    "invalid_input",
  ],
  [
    "unrelated target or foreground field",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "General"], foreground: true },
    "invalid_input",
  ],
  [
    "runtime extra model field",
    [workspace],
    {
      action: "sequence",
      buttons: ["Workspace", "General"],
      model: "fast",
    } as unknown as ComputerStep,
    "invalid_input",
  ],
  [
    "buttons on a non-sequence step",
    [workspace],
    { action: "click", ref: 1, buttons: ["Workspace", "General"] },
    "invalid_input",
  ],
  [
    "denied button in sequence",
    [workspace],
    { action: "sequence", buttons: ["Workspace", "Delete Account"], deny: ["delete"] },
    "invalid_input",
  ],
  [
    "first button missing from caller snapshot",
    [general],
    { action: "sequence", buttons: ["Workspace", "General"] },
    "invalid_ref",
  ],
  [
    "first button duplicated in caller snapshot",
    [workspace, button("Workspace", 2)],
    { action: "sequence", buttons: ["Workspace", "General"] },
    "invalid_ref",
  ],
  [
    "first button disabled in caller snapshot",
    [button("Workspace", 1, { enabled: false })],
    { action: "sequence", buttons: ["Workspace", "General"] },
    "invalid_ref",
  ],
  [
    "first button offscreen in caller snapshot",
    [button("Workspace", 1, { states: ["offscreen"] })],
    { action: "sequence", buttons: ["Workspace", "General"] },
    "invalid_ref",
  ],
  [
    "first button missing press action",
    [button("Workspace", 1, { actions: ["show_menu"] })],
    { action: "sequence", buttons: ["Workspace", "General"] },
    "unsupported_action",
  ],
])("rejects %s", (_, elements, step, expected) => {
  expect(ComputerUse.planStep(elements, undefined, step)).toBe(expected);
});

it.effect(
  "refuses sequence combined with other steps before touching the driver or receipts",
  () => {
    const calls: WorkerRequest[] = [];
    const layer = makeLayer((request) =>
      Effect.sync(() => {
        calls.push(request);
        return request.kind === "snapshot"
          ? { ok: true as const, snapshot: snapshotOf([workspace]) }
          : { ok: true as const };
      }),
    );
    return Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      const seq: ComputerStep = { action: "sequence", buttons: ["Workspace", "General"] };
      const click: ComputerStep = { action: "click", ref: 1 };
      expect(
        yield* code(computer.act("a", { snapshotId: shot.snapshotId, steps: [seq, click] })),
      ).toBe("invalid_input");
      expect(
        yield* code(computer.act("a", { snapshotId: shot.snapshotId, steps: [click, seq] })),
      ).toBe("invalid_input");
      expect(calls.filter((call) => call.kind === "action")).toHaveLength(0);
      // Receipt remains usable after validation rejection.
      const acted = yield* computer.act("a", { snapshotId: shot.snapshotId, steps: [click] });
      expect(acted.completed).toEqual(["accessibility"]);
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "completes a delayed multi-screen sequence while preserving cursor, takeover, receipt invalidation and final snapshot",
  () => {
    const calls: WorkerRequest[] = [];
    const cursorCues: string[] = [];
    let clicks = 0;
    let pollsAfterFirstClick = 0;
    const layer = makeLayer(
      (request) =>
        Effect.sync(() => {
          calls.push(request);
          if (request.kind === "action") {
            clicks++;
            return {
              ok: true as const,
              via: clicks === 1 ? ("takeover" as const) : ("accessibility" as const),
              ...(clicks === 1 ? { inputAt: 1234 } : {}),
            };
          }
          if (request.kind !== "snapshot") return { ok: true as const };
          if (request.app === "Notes") {
            return {
              ok: true as const,
              snapshot: snapshotOf([button("Note", 1)], { app: "Notes", pid: 77 }),
            };
          }
          if (clicks === 0) {
            return { ok: true as const, snapshot: snapshotOf([workspace, deleteButton]) };
          }
          if (clicks === 1) {
            pollsAfterFirstClick++;
            // Simulate 2 polls of transition lag before General appears.
            if (pollsAfterFirstClick < 3) {
              return { ok: true as const, snapshot: snapshotOf([workspace, deleteButton]) };
            }
            return {
              ok: true as const,
              snapshot: snapshotOf([label("General", 9), general, deleteButton]),
            };
          }
          if (clicks === 2) {
            return { ok: true as const, snapshot: snapshotOf([archive, deleteButton]) };
          }
          return { ok: true as const, snapshot: snapshotOf([label("Archived", 10)]) };
        }),
      {
        showComputerCursor: ({ cue }) =>
          Effect.sync(() => {
            if (cue) cursorCues.push(cue);
            return false;
          }),
      },
    );
    return Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shotA = yield* computer.snapshot("a", {
        app: "Settings",
        includeImage: false,
        roles: ["button"],
      });
      const shotB = yield* computer.snapshot("b", { app: "Settings", includeImage: false });
      const shotNotes = yield* computer.snapshot("c", { app: "Notes", includeImage: false });

      const running = yield* computer
        .act("a", {
          snapshotId: shotA.snapshotId,
          steps: [
            {
              action: "sequence",
              buttons: ["Workspace", "General", "Archive"],
              deny: ["Delete"],
            },
          ],
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("400 millis");
      const result = yield* Fiber.join(running);

      expect(result.error).toBeUndefined();
      expect(result.completed).toEqual(["sequence"]);
      expect(result.sequence).toMatchObject({
        status: "completed",
        buttons: ["Workspace", "General", "Archive"],
        clicked: [
          { index: 0, button: "Workspace", via: "takeover" },
          { index: 1, button: "General", via: "accessibility" },
          { index: 2, button: "Archive", via: "accessibility" },
        ],
        remaining: [],
      });
      expect(result.snapshot?.snapshotId).toBeDefined();
      expect(result.snapshot?.snapshotId).not.toBe(shotA.snapshotId);
      expect(result.before).toBeDefined();

      const actionCalls = calls.filter(
        (call): call is Extract<WorkerRequest, { kind: "action" }> => call.kind === "action",
      );
      expect(actionCalls.map((call) => call.target?.name)).toEqual([
        "Workspace",
        "General",
        "Archive",
      ]);
      expect(actionCalls.every((call) => call.action.kind === "press")).toBe(true);
      expect(actionCalls.map((call) => call.takeover)).toEqual([true, true, true]);
      expect(actionCalls[1]?.ownInputAt).toBe(1234);
      expect(cursorCues.filter((cue) => cue === "click")).toHaveLength(3);

      // Every sequence live view used the full unfiltered view, while final snapshot kept caller filters.
      const snapshotCalls = calls.filter(
        (call): call is Extract<WorkerRequest, { kind: "snapshot" }> =>
          call.kind === "snapshot" && call.app === "Settings",
      );
      const sequenceReads = snapshotCalls.slice(2, -1);
      expect(sequenceReads.length).toBeGreaterThanOrEqual(5);
      for (const read of sequenceReads) {
        expect(read.options).toEqual(SEQUENCE_VIEW);
      }
      expect(snapshotCalls.at(-1)?.options).toMatchObject({ roles: ["button"], offset: 0 });

      // Caller and same-PID peer receipts are invalidated; other apps stay valid.
      expect(
        yield* code(
          computer.act("a", { snapshotId: shotA.snapshotId, steps: [{ action: "click", ref: 1 }] }),
        ),
      ).toBe("snapshot_expired");
      expect(
        yield* code(
          computer.act("b", { snapshotId: shotB.snapshotId, steps: [{ action: "click", ref: 1 }] }),
        ),
      ).toBe("snapshot_expired");
      expect(
        yield* code(
          computer.act("c", {
            snapshotId: shotNotes.snapshotId,
            steps: [{ action: "click", ref: 1 }],
          }),
        ),
      ).toBe("success");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("stops immediately when authorization is revoked mid-sequence", () => {
  const calls: WorkerRequest[] = [];
  let clicks = 0;
  const layer = makeLayer((request, settings) =>
    Effect.gen(function* () {
      calls.push(request);
      if (request.kind === "action") {
        clicks++;
        yield* settings.updateSettings({ enableAgentComputerAccess: false }).pipe(Effect.orDie);
        return { ok: true as const, via: "accessibility" as const };
      }
      return {
        ok: true as const,
        snapshot: snapshotOf(clicks === 0 ? [workspace] : [general]),
      };
    }),
  );
  return Effect.gen(function* () {
    const computer = yield* ComputerUse.ComputerUse;
    const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
    const result = yield* computer.act("a", {
      snapshotId: shot.snapshotId,
      steps: [{ action: "sequence", buttons: ["Workspace", "General", "Archive"] }],
    });
    expect(result.completed).toEqual([]);
    expect(result.error?.code).toBe("disabled");
    expect(result.snapshotError?.code).toBe("disabled");
    expect(result.sequence).toMatchObject({
      status: "stopped",
      clicked: [{ index: 0, button: "Workspace", via: "accessibility" }],
      remaining: ["General", "Archive"],
      stopped: {
        index: 1,
        button: "General",
        reason: "unauthorized",
        clickAttempted: false,
        code: "disabled",
      },
    });
    expect(calls.filter((call) => call.kind === "action")).toHaveLength(1);
  }).pipe(Effect.provide(layer));
});

it.effect("refuses changed PID and truncated live views mid-sequence", () => {
  const pidCalls: WorkerRequest[] = [];
  let pidClicks = 0;
  const pidLayer = makeLayer((request) =>
    Effect.sync(() => {
      pidCalls.push(request);
      if (request.kind === "action") {
        pidClicks++;
        return { ok: true as const, via: "accessibility" as const };
      }
      return {
        ok: true as const,
        snapshot: pidClicks === 0 ? snapshotOf([workspace]) : snapshotOf([general], { pid: 99 }),
      };
    }),
  );
  const truncCalls: WorkerRequest[] = [];
  let truncSnapshots = 0;
  const truncLayer = makeLayer((request) =>
    Effect.sync(() => {
      truncCalls.push(request);
      if (request.kind !== "snapshot") return { ok: true as const };
      truncSnapshots++;
      return {
        ok: true as const,
        snapshot:
          truncSnapshots === 1
            ? snapshotOf([workspace])
            : snapshotOf([workspace], { truncated: true }),
      };
    }),
  );
  const pagedCalls: WorkerRequest[] = [];
  let pagedSnapshots = 0;
  const pagedLayer = makeLayer((request) =>
    Effect.sync(() => {
      pagedCalls.push(request);
      if (request.kind !== "snapshot") return { ok: true as const };
      pagedSnapshots++;
      return {
        ok: true as const,
        snapshot:
          pagedSnapshots === 1
            ? snapshotOf([workspace])
            : snapshotOf([workspace], { nextOffset: 1000 }),
      };
    }),
  );
  return Effect.gen(function* () {
    const pidResult = yield* Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      return yield* computer.act("a", {
        snapshotId: shot.snapshotId,
        steps: [{ action: "sequence", buttons: ["Workspace", "General"] }],
      });
    }).pipe(Effect.provide(pidLayer));
    expect(pidResult.error?.code).toBe("target_changed");
    expect(pidResult.sequence).toMatchObject({
      status: "stopped",
      clicked: [{ index: 0, button: "Workspace", via: "accessibility" }],
      remaining: ["General"],
      stopped: {
        index: 1,
        button: "General",
        reason: "app_changed",
        clickAttempted: false,
        code: "target_changed",
      },
    });
    expect(pidCalls.filter((call) => call.kind === "action")).toHaveLength(1);

    const truncResult = yield* Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      return yield* computer.act("a", {
        snapshotId: shot.snapshotId,
        steps: [{ action: "sequence", buttons: ["Workspace", "General"] }],
      });
    }).pipe(Effect.provide(truncLayer));
    expect(truncResult.error?.code).toBe("sequence_incomplete");
    expect(truncResult.sequence).toMatchObject({
      status: "stopped",
      clicked: [],
      remaining: ["Workspace", "General"],
      stopped: {
        index: 0,
        button: "Workspace",
        reason: "truncated",
        clickAttempted: false,
        code: "sequence_incomplete",
      },
    });
    expect(truncCalls.filter((call) => call.kind === "action")).toHaveLength(0);

    const pagedResult = yield* Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      return yield* computer.act("a", {
        snapshotId: shot.snapshotId,
        steps: [{ action: "sequence", buttons: ["Workspace", "General"] }],
      });
    }).pipe(Effect.provide(pagedLayer));
    expect(pagedResult.error?.code).toBe("sequence_incomplete");
    expect(pagedResult.sequence?.stopped).toMatchObject({
      index: 0,
      button: "Workspace",
      reason: "truncated",
      clickAttempted: false,
      code: "sequence_incomplete",
    });
    expect(pagedCalls.filter((call) => call.kind === "action")).toHaveLength(0);
  });
});

it.effect("stops immediately on ambiguous, disabled or non-pressable next buttons", () => {
  const runNextScreen = (nextElements: readonly ElementTarget[]) => {
    const calls: WorkerRequest[] = [];
    let clicks = 0;
    const layer = makeLayer((request) =>
      Effect.sync(() => {
        calls.push(request);
        if (request.kind === "action") {
          clicks++;
          return { ok: true as const, via: "accessibility" as const };
        }
        return {
          ok: true as const,
          snapshot: snapshotOf(clicks === 0 ? [workspace] : nextElements),
        };
      }),
    );
    return Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      const result = yield* computer.act("a", {
        snapshotId: shot.snapshotId,
        steps: [{ action: "sequence", buttons: ["Workspace", "General", "Archive"] }],
      });
      return { result, actionCount: calls.filter((call) => call.kind === "action").length };
    }).pipe(Effect.provide(layer));
  };

  return Effect.gen(function* () {
    const ambiguous = yield* runNextScreen([general, button("General", 5, { enabled: false })]);
    expect(ambiguous.actionCount).toBe(1);
    expect(ambiguous.result.error?.code).toBe("sequence_incomplete");
    expect(ambiguous.result.sequence).toMatchObject({
      status: "stopped",
      clicked: [{ index: 0, button: "Workspace", via: "accessibility" }],
      remaining: ["General", "Archive"],
      stopped: { index: 1, button: "General", reason: "ambiguous", clickAttempted: false },
    });

    const disabled = yield* runNextScreen([button("General", 2, { enabled: false })]);
    expect(disabled.actionCount).toBe(1);
    expect(disabled.result.sequence?.stopped).toMatchObject({
      index: 1,
      button: "General",
      reason: "disabled",
      clickAttempted: false,
    });

    const noPress = yield* runNextScreen([button("General", 2, { actions: ["show_menu"] })]);
    expect(noPress.actionCount).toBe(1);
    expect(noPress.result.sequence?.stopped).toMatchObject({
      index: 1,
      button: "General",
      reason: "unsupported_action",
      clickAttempted: false,
    });
  });
});

it.effect("never clicks an already visible later target or a stale unchanged page", () => {
  const runStale = (afterClick: readonly ElementTarget[]) => {
    const calls: WorkerRequest[] = [];
    let clicks = 0;
    const layer = makeLayer((request) =>
      Effect.sync(() => {
        calls.push(request);
        if (request.kind === "action") {
          clicks++;
          return { ok: true as const, via: "accessibility" as const };
        }
        return {
          ok: true as const,
          snapshot: snapshotOf(clicks === 0 ? [workspace, general] : afterClick),
        };
      }),
    );
    return Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      const result = yield* computer.act("a", {
        snapshotId: shot.snapshotId,
        steps: [{ action: "sequence", buttons: ["Workspace", "General"] }],
      });
      return {
        result,
        clickedNames: calls.flatMap((call) => (call.kind === "action" ? [call.target?.name] : [])),
      };
    }).pipe(Effect.provide(layer));
  };

  const unchangedCalls: WorkerRequest[] = [];
  const unchangedLayer = makeLayer((request) =>
    Effect.sync(() => {
      unchangedCalls.push(request);
      if (request.kind === "action") return { ok: true as const, via: "accessibility" as const };
      return { ok: true as const, snapshot: snapshotOf([workspace]) };
    }),
  );

  return Effect.gen(function* () {
    // Same stale page with General already visible.
    const samePage = yield* runStale([workspace, general]);
    expect(samePage.clickedNames).toEqual(["Workspace"]);
    expect(samePage.result.error?.code).toBe("sequence_incomplete");
    expect(samePage.result.sequence?.stopped).toMatchObject({
      index: 1,
      button: "General",
      reason: "stale",
      clickAttempted: false,
    });

    // Unrelated state changed, but General was already visible on the previous screen.
    const changedElsewhere = yield* runStale([
      button("Workspace", 1, { states: ["selected"] }),
      label("Updating", 8),
      general,
    ]);
    expect(changedElsewhere.clickedNames).toEqual(["Workspace"]);
    expect(changedElsewhere.result.sequence?.stopped).toMatchObject({
      index: 1,
      button: "General",
      reason: "stale",
      clickAttempted: false,
    });

    // Page never changed after clicking Workspace and General never appeared.
    const unchanged = yield* Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      const running = yield* computer
        .act("a", {
          snapshotId: shot.snapshotId,
          steps: [{ action: "sequence", buttons: ["Workspace", "General"] }],
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      return yield* Fiber.join(running);
    }).pipe(Effect.provide(unchangedLayer));
    expect(unchanged.error?.code).toBe("sequence_incomplete");
    expect(unchanged.sequence?.stopped).toMatchObject({
      index: 1,
      button: "General",
      reason: "stale",
      clickAttempted: false,
    });
    expect(unchangedCalls.filter((call) => call.kind === "action")).toHaveLength(1);
  });
});

it.effect(
  "waits a bounded short time for a missing next button and reports partial progress",
  () => {
    const calls: WorkerRequest[] = [];
    let clicks = 0;
    const layer = makeLayer((request) =>
      Effect.sync(() => {
        calls.push(request);
        if (request.kind === "action") {
          clicks++;
          return { ok: true as const, via: "accessibility" as const };
        }
        return {
          ok: true as const,
          snapshot: snapshotOf(clicks === 0 ? [workspace] : [button("Billing", 5)]),
        };
      }),
    );
    return Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      const running = yield* computer
        .act("a", {
          snapshotId: shot.snapshotId,
          steps: [{ action: "sequence", buttons: ["Workspace", "General", "Archive"] }],
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      const result = yield* Fiber.join(running);

      expect(result.completed).toEqual([]);
      expect(result.error?.code).toBe("sequence_incomplete");
      expect(result.sequence).toMatchObject({
        status: "stopped",
        clicked: [{ index: 0, button: "Workspace", via: "accessibility" }],
        remaining: ["General", "Archive"],
        stopped: {
          index: 1,
          button: "General",
          reason: "missing",
          clickAttempted: false,
          code: "sequence_incomplete",
        },
      });
      expect(result.snapshot?.snapshotId).toBeDefined();
      expect(calls.filter((call) => call.kind === "action")).toHaveLength(1);
      // Bounded polling stays well below the worker session request limit.
      expect(calls.filter((call) => call.kind === "snapshot").length).toBeLessThanOrEqual(15);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("does not retry a failed click and reports that the click was attempted", () => {
  const calls: WorkerRequest[] = [];
  let actionCount = 0;
  const layer = makeLayer((request) =>
    Effect.sync(() => {
      calls.push(request);
      if (request.kind === "action") {
        actionCount++;
        return actionCount === 2
          ? { ok: false as const, code: "failed" as const }
          : { ok: true as const, via: "accessibility" as const };
      }
      return {
        ok: true as const,
        snapshot: snapshotOf(actionCount === 0 ? [workspace] : [general]),
      };
    }),
  );
  return Effect.gen(function* () {
    const computer = yield* ComputerUse.ComputerUse;
    const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
    const result = yield* computer.act("a", {
      snapshotId: shot.snapshotId,
      steps: [{ action: "sequence", buttons: ["Workspace", "General", "Archive"] }],
    });

    expect(result.completed).toEqual([]);
    expect(result.error?.code).toBe("failed");
    expect(result.sequence).toMatchObject({
      status: "stopped",
      clicked: [{ index: 0, button: "Workspace", via: "accessibility" }],
      remaining: ["General", "Archive"],
      stopped: {
        index: 1,
        button: "General",
        reason: "action_failed",
        clickAttempted: true,
        code: "failed",
      },
    });
    expect(result.snapshot?.snapshotId).toBeDefined();
    expect(calls.flatMap((call) => (call.kind === "action" ? [call.target?.name] : []))).toEqual([
      "Workspace",
      "General",
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "leaves room for the final snapshot even when all seven transitions take two seconds",
  () => {
    const buttons = Array.from({ length: 8 }, (_, i) => "Step " + i);
    let clicks = 0;
    let reads = 0;
    let requests = 0;
    const layer = makeLayer((request) =>
      Effect.sync(() => {
        requests++;
        if (request.kind === "action") {
          clicks++;
          reads = 0;
          return { ok: true as const, via: "accessibility" as const };
        }
        const ready = clicks === 0 || ++reads === 7;
        const controls =
          clicks === 8 ? [label("Done", 9)] : ready ? [button(buttons[clicks]!)] : [];
        return { ok: true as const, snapshot: snapshotOf(controls) };
      }),
    );
    return Effect.gen(function* () {
      const computer = yield* ComputerUse.ComputerUse;
      const shot = yield* computer.snapshot("a", { app: "Settings", includeImage: false });
      requests = 0;
      const batch = yield* computer
        .act("a", { snapshotId: shot.snapshotId, steps: [{ action: "sequence", buttons }] })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("14 seconds");
      const result = yield* Fiber.join(batch);
      expect(result.completed).toEqual(["sequence"]);
      expect(result.snapshot?.elements[0]?.name).toBe("Done");
      expect(requests).toBeLessThanOrEqual(64);
    }).pipe(Effect.provide(layer));
  },
);
