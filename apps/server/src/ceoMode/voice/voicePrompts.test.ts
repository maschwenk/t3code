import { assert, describe, it } from "@effect/vitest";

import { lineEmptyText, resumeMessage, spokenCard } from "./voicePrompts.ts";
import { DATABASE_QUESTION, voiceBrief, voiceCard } from "./voiceTestCards.ts";

describe("spokenCard", () => {
  it("reads a ready card's spoken text and numbers its options the way a pick names them", () => {
    assert.strictEqual(
      spokenCard(voiceCard()),
      "Fix the flaky login test. The login test fix is pushed and its checks passed. Option one: Merge it. Option two: Merge, check tomorrow. Option three: Done here.",
    );
  });

  it("reads why a card without a brief is here, and its question", () => {
    const waiting = voiceCard({
      title: "Run the billing migration",
      reason: "waiting",
      question: DATABASE_QUESTION,
      brief: { status: "writing", startedAt: "2026-12-10T14:59:00.000Z" },
    });
    assert.strictEqual(
      spokenCard(waiting),
      "Run the billing migration. It is waiting on you. It asks: Which database should the migration run on? Choice one: Staging. Choice two: Production. Its brief is still being written.",
    );
  });

  it("cuts a long card at a sentence end, so the voice never stops mid-word", () => {
    const long = spokenCard(
      voiceCard({
        brief: { status: "ready", brief: voiceBrief([], "The checks passed. ".repeat(100)) },
      }),
    );
    assert.isAtMost(long.length, 1_400);
    assert.isTrue(long.endsWith("The checks passed."));
  });
});

describe("after a hang-up", () => {
  it("tells the new session what was already done, so it never repeats an action", () => {
    const text = resumeMessage({
      history: ["Fix the flaky login test: Merge it"],
      card: "Run the billing migration. It is waiting on you.",
      cardIsNew: false,
    });
    assert.include(text, "Earlier in this session: Fix the flaky login test: Merge it.");
    assert.include(text, "never repeat them");
    assert.include(text, "Do not read the card again unless the user asks.");
    assert.include(
      resumeMessage({ history: [], card: "Run the billing migration.", cardIsNew: true }),
      "A new card follows. Wait for it.",
    );
  });

  it("sums up the session when the line runs out", () => {
    assert.strictEqual(
      lineEmptyText({ sent: 8, settled: 2, snoozed: 0, skipped: 1 }, 18),
      "That was the last card: 8 sent, 2 settled, 1 skipped. 18 working.",
    );
  });
});
