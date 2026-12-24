import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { cursorCue, fallbackAgentName, lookTarget, make } from "./agentCursor.ts";

const element = (
  role: string,
  bounds: { x: number; y: number; width: number; height: number } | null,
) => ({
  ref: 1,
  role,
  name: null,
  value: null,
  enabled: true,
  editable: false,
  actions: [],
  bounds,
  description: null,
  states: [],
  depth: 0,
  path: [0],
  stableId: null,
});

describe("agent cursor signals", () => {
  it.effect("shows each click but waits only for the cursor to travel to a new target", () => {
    const glides: number[] = [];
    return Effect.gen(function* () {
      const cursor = yield* make;
      const click = cursor.point(
        "a",
        { kind: "click", button: "left", count: 1 },
        { x: 20, y: 30 },
      );
      const both = yield* click.pipe(
        Effect.andThen(click),
        Effect.forkChild({ startImmediately: true }),
      );
      const duration = glides[0]!;
      assert.isAbove(duration, 0);
      assert.isBelow(duration, 150);
      yield* TestClock.adjust(duration - 1);
      assert.lengthOf(glides, 1);
      yield* TestClock.adjust(1);
      assert.deepEqual(glides, [duration, 0]);
      assert.deepEqual(both.pollUnsafe(), Exit.void);
    }).pipe(
      Effect.provide(
        DesktopTelemetryReceiver.layerTest({
          showComputerCursor: ({ durationMs, cue }) =>
            Effect.sync(() => {
              assert.strictEqual(cue, "click");
              glides.push(durationMs!);
              return true;
            }),
        }),
      ),
    );
  });

  it("looks at the window's title area, and not at all without a window frame", () => {
    const target = lookTarget({
      elements: [
        element("button", { x: 5, y: 5, width: 10, height: 10 }),
        element("window", { x: 2872, y: 354, width: 230, height: 408 }),
      ],
    });
    assert.deepEqual(target?.point, { x: 2987, y: 368 });
    assert.isUndefined(
      lookTarget({ elements: [element("window", { x: 0, y: 0, width: 0, height: 0 })] }),
    );
  });

  it("names agents from provider instance ids when no display name is known", () => {
    assert.strictEqual(fallbackAgentName("claudeAgent"), "Claude");
    assert.strictEqual(fallbackAgentName("codex-work"), "Codex");
    assert.strictEqual(fallbackAgentName("my-runner"), "my-runner");
    assert.strictEqual(fallbackAgentName(""), "Agent");
  });

  it("maps actions to the cue the user sees", () => {
    assert.strictEqual(cursorCue({ kind: "menu", path: ["File", "New"] }, "window"), "menu");
    assert.strictEqual(cursorCue({ kind: "press" }, "combo_box"), "menu");
    assert.strictEqual(cursorCue({ kind: "press" }, "button"), "click");
    assert.strictEqual(cursorCue({ kind: "scroll", dx: 0, dy: -300 }, "group"), "scrollUp");
    assert.strictEqual(
      cursorCue({ kind: "perform", action: "scroll_left_by_page" }, "group"),
      "scrollLeft",
    );
    assert.strictEqual(
      cursorCue({ kind: "click", button: "left", count: 2 }, "table_cell"),
      "doubleClick",
    );
  });
});
