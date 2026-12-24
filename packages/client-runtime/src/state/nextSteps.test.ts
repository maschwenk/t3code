// oxlint-disable effecttsgo/global-date -- Tests exercise the local calendar day after now.
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { nextStepSnoozeUntil, offeredNextSteps } from "./nextSteps.ts";

const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const run = (
  id: RunId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  started = true,
): OrchestrationV2Run => ({
  id,
  threadId: ThreadId.make("thread-1"),
  ordinal,
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-5-5" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message-${ordinal}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: now,
  startedAt: started ? now : null,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
});
const summary = (value: OrchestrationV2Run) => ({
  runId: value.id,
  status: value.status,
  requestedAt: null,
  startedAt: value.startedAt === null ? null : "2026-06-20T00:00:00.000Z",
  completedAt: "2026-06-20T00:00:00.000Z",
  assistantMessageId: null,
});
const offerFor = (runId: RunId) => ({
  runId,
  status: "ready" as const,
  pills: [{ label: "Retry", message: "retry", detail: "" }],
});

describe("offeredNextSteps", () => {
  it("offers pills after completed, failed, and stopped runs, but not while one is running", () => {
    for (const status of ["completed", "failed", "interrupted", "cancelled"] as const) {
      const turn = run(RunId.make("run-1"), 1, status);
      const offer = offerFor(turn.id);
      expect(offeredNextSteps(offer, summary(turn), [turn])).toBe(offer);
    }
    const running = run(RunId.make("run-1"), 1, "running");
    expect(offeredNextSteps(offerFor(running.id), summary(running), [running])).toBeNull();
  });

  it("keeps the finished turn's pills after a queued message was promoted to Steer, until a newer run ran", () => {
    const turn = run(RunId.make("run-1"), 1, "completed");
    const offer = offerFor(turn.id);
    const steered = run(RunId.make("run-2"), 2, "cancelled", false);
    expect(offeredNextSteps(offer, summary(steered), [turn, steered])).toBe(offer);

    const next = run(RunId.make("run-2"), 2, "completed");
    expect(offeredNextSteps(offer, summary(next), [turn, next])).toBeNull();

    // Cached detail that predates the shell's cancelled run cannot vouch for what ran in between.
    const unseen = run(RunId.make("run-3"), 3, "cancelled", false);
    expect(offeredNextSteps(offer, summary(unseen), [turn])).toBeNull();
  });
});

describe("nextStepSnoozeUntil", () => {
  it("wakes at the user's own tomorrow time, or 9 AM tomorrow without one", () => {
    const evening = new Date(2026, 5, 20, 21, 30);
    expect(nextStepSnoozeUntil([{ kind: "at", day: "tomorrow", time: "07:15" }], evening)).toBe(
      new Date(2026, 5, 21, 7, 15).toISOString(),
    );
    expect(nextStepSnoozeUntil([{ kind: "after", minutes: 60 }], evening)).toBe(
      new Date(2026, 5, 21, 9, 0).toISOString(),
    );
  });
});
