import { NodeId, ProviderThreadId, ProviderTurnId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";

import {
  currentStreak,
  extendStreak,
  NO_STREAK,
  tokensPerMinute,
  turnTokenSample,
} from "./ceoFleet.ts";
import { minutesAgo, NOW_MS } from "./testkit.ts";

const MINUTE = 60_000;

const turn = (
  overrides: Partial<OrchestrationV2ProviderTurn> = {},
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make("turn:1"),
  providerThreadId: ProviderThreadId.make("provider-thread:1"),
  nodeId: NodeId.make("node:1"),
  runAttemptId: null,
  nativeTurnRef: null,
  ordinal: 1,
  status: "completed",
  startedAt: minutesAgo(10),
  completedAt: minutesAgo(0),
  turnTokenUsage: {
    usageScope: "main_agent",
    usageStatus: "complete",
    // Input counts cache reads and writes.
    inputTokens: 40_000,
    cachedInputTokens: 30_000,
    outputTokens: 2_000,
    hasSubagents: true,
    otherUsage: { inputTokens: 7_000, outputTokens: 1_000 },
  },
  ...overrides,
});

describe("fleet tokens", () => {
  it("counts a finished turn's input with cache, its output and its subagents' tokens", () => {
    assert.deepStrictEqual(turnTokenSample(turn()), {
      startedAtMs: NOW_MS - 10 * MINUTE,
      completedAtMs: NOW_MS,
      tokens: 50_000,
    });
  });

  it("skips a turn that is still running, reported nothing, or only ran a local command", () => {
    assert.isNull(turnTokenSample(turn({ status: "running", completedAt: null })));
    const { turnTokenUsage: _omit, ...withoutUsage } = turn();
    assert.isNull(turnTokenSample(withoutUsage));
    assert.isNull(
      turnTokenSample(
        turn({
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens: 900,
            outputTokens: 10,
            hasSubagents: false,
            localCommand: true,
          },
        }),
      ),
    );
  });

  it("spreads each turn's tokens over the time it ran, counting only the part inside the window", () => {
    const recent = { startedAtMs: NOW_MS - 10 * MINUTE, completedAtMs: NOW_MS, tokens: 30_000 };
    // Half of this 30-minute turn falls inside the 15-minute window.
    const long = { startedAtMs: NOW_MS - 30 * MINUTE, completedAtMs: NOW_MS, tokens: 30_000 };
    const before = {
      startedAtMs: NOW_MS - 60 * MINUTE,
      completedAtMs: NOW_MS - 20 * MINUTE,
      tokens: 99_000,
    };
    assert.strictEqual(tokensPerMinute([recent], NOW_MS), 2_000);
    assert.strictEqual(tokensPerMinute([long], NOW_MS), 1_000);
    assert.strictEqual(tokensPerMinute([before], NOW_MS), 0);
    assert.strictEqual(tokensPerMinute([recent, long, before], NOW_MS), 3_000);
  });

  it("counts a turn with no start time all at once when it ended", () => {
    const instant = { startedAtMs: null, completedAtMs: NOW_MS - MINUTE, tokens: 15_000 };
    assert.strictEqual(tokensPerMinute([instant], NOW_MS), 1_000);
  });
});

describe("streak", () => {
  it("grows while each answer comes within a minute of the last, and resets after a pause", () => {
    let streak = extendStreak(NO_STREAK, NOW_MS);
    streak = extendStreak(streak, NOW_MS + 40_000);
    streak = extendStreak(streak, NOW_MS + 80_000);
    assert.strictEqual(currentStreak(streak, NOW_MS + 90_000), 3);
    assert.strictEqual(currentStreak(streak, NOW_MS + 200_000), 0);
    assert.strictEqual(extendStreak(streak, NOW_MS + 200_000).count, 1);
  });
});
