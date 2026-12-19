import { CEO_QUESTION_UNREAD_REASON } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { NOW_MS } from "../testkit.ts";
import { parseSnoozeTime, planVoiceAction, type VoiceToolCall } from "./voiceActions.ts";
import {
  DATABASE_QUESTION,
  SLACK_OPTIONS,
  voiceBrief,
  voiceCard,
  voiceFactoryCard,
  voiceSplitCard,
} from "./voiceTestCards.ts";

const BAD_TIME = "I couldn't use that snooze time, so nothing changed.";

let nextId = 0;
const call = (name: string, input: unknown): VoiceToolCall => ({
  id: `toolu_${++nextId}`,
  name,
  input,
});

const plan = (...calls: ReadonlyArray<VoiceToolCall>) =>
  planVoiceAction(calls, voiceCard(), NOW_MS);

describe("planVoiceAction", () => {
  it("only rechecks when the assistant also proposes sending a message", () => {
    const result = plan(
      call("reply", { message: "Check CI" }),
      call("refresh", { what: "Did CI pass?" }),
    );
    assert.deepStrictEqual(result.act?.action, { kind: "refresh", question: "Did CI pass?" });
  });
  it("turns a spoken pick into that option, counted from one as the card reads it", () => {
    const result = plan(call("option", { number: 2, readback: "Merging, and checking tomorrow." }));
    assert.deepStrictEqual(result.act, {
      action: { kind: "option", index: 1 },
      readback: "Sending option two: Merge, check tomorrow.",
    });
    assert.deepStrictEqual(result.problems, []);
  });

  it("changes nothing for an option the card does not have, or an unreadable number", () => {
    assert.deepStrictEqual(plan(call("option", { number: 4 })), {
      act: null,
      readMore: null,
      problems: ["The card has no option four; nothing changed."],
    });
    assert.isNull(plan(call("option", { number: 1.5 })).act);
    assert.isNull(plan(call("option", { which: "first" })).act);
  });

  it("sends a free-form instruction as the user's message", () => {
    const result = plan(call("reply", { message: "  rebase on main, then rerun the checks  " }));
    assert.deepStrictEqual(result.act, {
      action: { kind: "reply", text: "rebase on main, then rerun the checks" },
      readback: "Sending that.",
    });
    assert.isNull(plan(call("reply", { message: "   " })).act);
  });

  it("answers the card's question with a choice, and only when it has one", () => {
    const asking = voiceCard({ reason: "waiting", question: DATABASE_QUESTION });
    assert.deepStrictEqual(planVoiceAction([call("choice", { number: 2 })], asking, NOW_MS).act, {
      action: { kind: "choice", index: 1 },
      readback: "Answering: Production.",
    });
    assert.deepStrictEqual(plan(call("choice", { number: 1 })).problems, [
      "That choice isn't on this card; nothing changed.",
    ]);
    const approval = voiceCard({
      reason: "waiting",
      question: { ...DATABASE_QUESTION, kind: "approval", questionId: null, answeredBy: "thread" },
    });
    assert.isNull(planVoiceAction([call("choice", { number: 1 })], approval, NOW_MS).act);
  });

  it("takes only a skip while CTO mode can't read the card's question, and says why with its words", () => {
    const unread = voiceCard({ reason: "waiting", questionUnread: true });
    for (const refused of [
      call("settle", {}),
      call("snooze", {}),
      call("option", { number: 1 }),
      call("reply", { message: "use staging" }),
      call("choice", { number: 1 }),
    ]) {
      assert.deepStrictEqual(planVoiceAction([refused], unread, NOW_MS), {
        act: null,
        readMore: null,
        problems: [`Nothing changed: ${CEO_QUESTION_UNREAD_REASON}`],
      });
    }
    assert.deepStrictEqual(planVoiceAction([call("skip", {})], unread, NOW_MS).act?.action, {
      kind: "skip",
    });
  });

  it("sends and snoozes in one request, as one action, so the second half is not refused", () => {
    const withTime = plan(
      call("reply", { message: "merge it", snooze_until: "2026-12-14T09:00:00-05:00" }),
    );
    assert.deepStrictEqual(withTime.act?.action, {
      kind: "reply",
      text: "merge it",
      snoozeAfter: { until: "2026-12-14T14:00:00.000Z" },
    });

    const twoCalls = plan(
      call("option", { number: 1, readback: "Merging it." }),
      call("snooze", { readback: "Snoozing until 8 AM." }),
    );
    assert.deepStrictEqual(twoCalls.act, {
      action: { kind: "option", index: 0, snoozeAfter: {} },
      readback: "Sending option one: Merge it, then snoozing until 8 AM.",
    });
    assert.deepStrictEqual(twoCalls.problems, []);
  });

  it("confirms a pick that acts in the user's name by saying what it does, after any snooze", () => {
    const slack = voiceCard({ brief: { status: "ready", brief: voiceBrief(SLACK_OPTIONS) } });
    const posts = 'Posts "Release 1.4 is out" to #eng in Slack as you.';
    const pick = (...calls: ReadonlyArray<VoiceToolCall>) =>
      planVoiceAction(calls, slack, NOW_MS).act?.readback;
    assert.strictEqual(
      pick(call("option", { number: 2, readback: "Posting the update" })),
      `Sending option two: Post the update. ${posts}`,
    );
    assert.strictEqual(
      pick(
        call("option", { number: 2, readback: "Posting the update." }),
        call("snooze", { readback: "Snoozing until 8 AM." }),
      ),
      `Sending option two: Post the update, then snoozing until 8 AM. ${posts}`,
    );
    assert.strictEqual(
      pick(call("option", { number: 1, readback: "Merging it." })),
      "Sending option one: Merge it.",
    );
  });

  it("refuses a snooze time with no zone or in the past, and then sends nothing either", () => {
    assert.deepStrictEqual(plan(call("snooze", { until: "2026-12-11T09:00:00" })).problems, [
      BAD_TIME,
    ]);
    assert.deepStrictEqual(plan(call("snooze", { until: "2026-12-09T09:00:00Z" })).problems, [
      BAD_TIME,
    ]);
    // The user asked for both; sending the message without the snooze would be half of it.
    assert.isNull(plan(call("reply", { message: "merge it", snooze_until: "tomorrow" })).act);
    assert.isNull(
      plan(call("option", { number: 1 }), call("snooze", { until: "2026-12-09T09:00:00Z" })).act,
    );
  });

  it("takes only the first action and says which ones it did not do", () => {
    const result = plan(call("option", { number: 1 }), call("settle", {}));
    assert.deepStrictEqual(result.act?.action, { kind: "option", index: 0 });
    assert.deepStrictEqual(result.problems, ["I skipped the extra settle request."]);
    // A settle sends no message, so a snooze after it is a second action.
    assert.deepStrictEqual(plan(call("settle", {}), call("snooze", {})).problems, [
      "I skipped the extra snooze request.",
    ]);
  });

  it("reads more of the thread before acting when Claude asks to", () => {
    const result = plan(call("option", { number: 1 }), call("read_more", { what: "the CI run" }));
    assert.deepStrictEqual(result, { act: null, readMore: "the CI run", problems: [] });
  });

  it("does nothing when Claude only talks", () => {
    assert.deepStrictEqual(plan(), { act: null, readMore: null, problems: [] });
  });

  it("settles, skips or snoozes nothing when the tool's input is unreadable", () => {
    const unreadable = {
      act: null,
      readMore: null,
      problems: ["Something went wrong reading that request; nothing changed."],
    };
    // The CLI route turns input that is not JSON into null.
    assert.deepStrictEqual(plan(call("settle", null)), unreadable);
    assert.deepStrictEqual(plan(call("skip", { readback: 7 })), unreadable);
    // A broken snooze after a message must not become the default 8 AM one.
    assert.deepStrictEqual(
      plan(call("reply", { message: "merge it" }), call("snooze", { until: 12_345 })),
      unreadable,
    );
    assert.deepStrictEqual(plan(call("option", { number: 1 }), call("snooze", null)), unreadable);
  });

  it("snoozes to the server's default without a time, and to an exact time with one", () => {
    assert.deepStrictEqual(plan(call("snooze", {})).act?.action, { kind: "snooze" });
    assert.deepStrictEqual(plan(call("snooze", { until: "2026-12-11T15:30:00Z" })).act?.action, {
      kind: "snooze",
      until: "2026-12-11T15:30:00.000Z",
    });
  });
});

describe("parseSnoozeTime", () => {
  it("converts a zoned time to UTC", () => {
    assert.strictEqual(
      parseSnoozeTime("2026-12-11T09:00-05:00", NOW_MS),
      "2026-12-11T14:00:00.000Z",
    );
    assert.isNull(parseSnoozeTime("next Monday", NOW_MS));
  });
});

describe("planVoiceAction on a factory card", () => {
  const merge = voiceFactoryCard();
  const onMerge = (...calls: ReadonlyArray<VoiceToolCall>) => planVoiceAction(calls, merge, NOW_MS);

  it("turns a spoken pick into that option's key and says what it does", () => {
    assert.deepStrictEqual(onMerge(call("option", { number: 2 })).act, {
      action: { kind: "option", index: 1 },
      factory: { kind: "option", key: "hold" },
      readback:
        "Choosing option two: Hold. Leaves the pull request open. Bring the card back from the factory board.",
    });
    assert.deepStrictEqual(onMerge(call("option", { number: 3 })).problems, [
      "The card has no option three; nothing changed.",
    ]);
  });

  it("answers but says so when a snooze came with the answer, since factory cards don't snooze", () => {
    const picked = onMerge(call("option", { number: 1, snooze_until: "tomorrow 9am" }));
    assert.deepStrictEqual(picked.act?.factory, { kind: "option", key: "merge" });
    assert.deepStrictEqual(picked.problems, [
      "I skipped the snooze: a factory card can't be snoozed.",
    ]);
    const answered = planVoiceAction(
      [call("reply", { message: "Split the ledger work in two", snooze_until: "tomorrow" })],
      voiceSplitCard(),
      NOW_MS,
    );
    assert.deepStrictEqual(answered.act?.factory, {
      kind: "reply",
      text: "Split the ledger work in two",
    });
    assert.deepStrictEqual(answered.problems, [
      "I skipped the snooze: a factory card can't be snoozed.",
    ]);
  });

  it("takes the user's own words only on a card that asks for them", () => {
    assert.deepStrictEqual(onMerge(call("reply", { message: "merge after lunch" })), {
      act: null,
      readMore: null,
      problems: ["This card takes one of its options, not your own words; nothing changed."],
    });
    const split = planVoiceAction(
      [call("reply", { message: "Split the ledger work in two" })],
      voiceSplitCard(),
      NOW_MS,
    );
    assert.deepStrictEqual(split.act, {
      action: { kind: "reply", text: "Split the ledger work in two" },
      factory: { kind: "reply", text: "Split the ledger work in two" },
      readback: "Asking the lead to redo the split.",
    });
  });

  it("skips, and refuses what only a thread takes", () => {
    assert.deepStrictEqual(onMerge(call("skip", { readback: "Later." })).act?.factory, {
      kind: "skip",
    });
    for (const name of ["settle", "snooze", "refresh"]) {
      const result = onMerge(call(name, name === "refresh" ? { what: "checks" } : {}));
      assert.isNull(result.act);
      assert.deepStrictEqual(result.problems, [
        "A factory card can't be settled, snoozed or rechecked; nothing changed. Say skip to move on.",
      ]);
    }
    assert.isNull(onMerge(call("choice", { number: 1 })).act);
  });
});
