import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";

import * as LiveActivity from "./liveActivity.ts";

const NOW_MS = Date.parse("2026-11-16T12:00:00.000Z");

function state(
  index: number,
  phase: RelayAgentActivityState["phase"],
  threadTitle = `Thread ${index}`,
): RelayAgentActivityState {
  return {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make(`thread-${index}`),
    projectTitle: "t3code",
    threadTitle,
    phase,
    headline: "Agent update",
    modelTitle: "claude-opus-5-5",
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW_MS - index * 1_000)),
    deepLink: `/threads/env-1/thread-${index}`,
  };
}

describe("makeAggregateState", () => {
  it("lists threads waiting on the user first, and counts only unfinished work", () => {
    const aggregate = LiveActivity.makeAggregateState({
      states: [state(1, "running"), state(2, "completed"), state(3, "waiting_for_input")],
      nowMs: NOW_MS,
    });
    assert.deepStrictEqual(
      aggregate?.activities.map((row) => `${row.threadId}: ${row.status}`),
      ["thread-3: Input", "thread-1: Working", "thread-2: Done"],
    );
    assert.equal(aggregate?.activeCount, 2);
  });

  it("drops a run that stopped reporting two hours ago", () => {
    assert.isNull(
      LiveActivity.makeAggregateState({
        states: [state(1, "running")],
        nowMs: NOW_MS + 2 * 60 * 60 * 1_000 + 1,
      }),
    );
  });
});

describe("makeLiveActivityPush", () => {
  it("fits five long multibyte titles under APNs' 4 KB limit", () => {
    const title = "修正".repeat(60);
    const aggregate = LiveActivity.makeAggregateState({
      states: [1, 2, 3, 4, 5].map((index) => state(index, "running", title)),
      nowMs: NOW_MS,
    });
    const push = LiveActivity.makeLiveActivityPush({
      event: "update",
      state: aggregate,
      highPriority: true,
      nowSeconds: NOW_MS / 1_000,
    });
    const bytes = new TextEncoder().encode(JSON.stringify(push.payload)).byteLength;
    assert.isAtMost(bytes, 4096);
    const props = JSON.parse(
      (push.payload as { aps: { "content-state": { props: string } } }).aps["content-state"].props,
    ) as { activities: ReadonlyArray<unknown> };
    assert.isAbove(props.activities.length, 0);
  });
});
