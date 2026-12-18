import { CEO_QUESTION_UNREAD_REASON, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  cardReadContent,
  followLine,
  lineEmptyText,
  resultReadContent,
  resumeMessage,
  spokenCard,
  startedSaying,
} from "./voicePrompts.ts";
import {
  DATABASE_QUESTION,
  SLACK_OPTIONS,
  voiceBrief,
  voiceCard,
  voiceFactoryCard,
  voiceSplitCard,
} from "./voiceTestCards.ts";

const POSTS = 'Posts "Release 1.4 is out" to #eng in Slack as you.';

describe("followLine", () => {
  const login = voiceCard();
  const billing = voiceCard({
    threadId: ThreadId.make("thread:billing"),
    title: "Run the billing migration",
  });

  it("moves on when the card it read was skipped to the back, though it is still in the line", () => {
    const skipped = { ...login, skipped: true };
    assert.deepStrictEqual(followLine(login, [billing, skipped]), { kind: "new", card: billing });
    // The only card left: stay on it rather than read the card just skipped again.
    assert.strictEqual(followLine(login, [skipped]).kind, "same");
  });

  it("stays on the card the user is talking about when another lands ahead of it", () => {
    // "Skip this one" while a returning thread jumps to the front must still skip the card read.
    assert.deepStrictEqual(followLine(login, [billing, login]), { kind: "same", card: login });
    assert.deepStrictEqual(followLine(login, [billing]), { kind: "new", card: billing });
  });

  it("reads the same card again when its thread moved on or its brief arrived, and not otherwise", () => {
    assert.strictEqual(followLine(login, [login, billing]).kind, "same");
    assert.strictEqual(
      followLine(login, [{ ...login, briefKey: "run:voice2|-|-|active" }]).kind,
      "update",
    );
    const writing = voiceCard({
      brief: { status: "writing", startedAt: "2026-12-10T14:59:00.000Z" },
    });
    assert.strictEqual(followLine(writing, [login]).kind, "update");
  });

  it("reads the card again once CTO mode can read its question, so the user hears it", () => {
    const unread = voiceCard({ reason: "waiting", questionUnread: true });
    const asking = voiceCard({ reason: "waiting", question: DATABASE_QUESTION });
    assert.deepStrictEqual(followLine(unread, [asking]), { kind: "update", card: asking });
    assert.strictEqual(followLine(unread, [unread]).kind, "same");
  });

  it("reads the first card when voice starts, and notices an empty line", () => {
    assert.deepStrictEqual(followLine(null, [billing, login]), { kind: "new", card: billing });
    assert.deepStrictEqual(followLine(login, []), { kind: "empty" });
  });
});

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

  it("offers no options while CTO mode can't read the card's question, only why, opening it, or skip", () => {
    const unread = voiceCard({ reason: "waiting", questionUnread: true });
    assert.strictEqual(
      spokenCard(unread),
      `Fix the flaky login test. The login test fix is pushed and its checks passed. ${CEO_QUESTION_UNREAD_REASON} Or say skip to move on.`,
    );
    const long = spokenCard({
      ...unread,
      brief: { status: "ready", brief: voiceBrief([], "The checks passed. ".repeat(100)) },
    });
    assert.isAtMost(long.length, 1_400);
    assert.isTrue(
      long.endsWith(`The checks passed. ${CEO_QUESTION_UNREAD_REASON} Or say skip to move on.`),
    );
  });

  it("says what an option does outside the thread right after offering it, and nothing for the rest", () => {
    const slack = voiceCard({ brief: { status: "ready", brief: voiceBrief(SLACK_OPTIONS) } });
    assert.strictEqual(
      spokenCard(slack),
      `Fix the flaky login test. The login test fix is pushed and its checks passed. Option one: Merge it. Option two: Post the update. ${POSTS}`,
    );
  });

  it("says once, after the options, what every option shares, as when the writer couldn't check", () => {
    const unchecked =
      "Not checked: written from the run summary, so what this does outside the thread is unknown.";
    const options = voiceBrief().options.map((option) => ({ ...option, outsideEffect: unchecked }));
    assert.strictEqual(
      spokenCard(voiceCard({ brief: { status: "ready", brief: voiceBrief(options) } })),
      `Fix the flaky login test. The login test fix is pushed and its checks passed. Option one: Merge it. Option two: Merge, check tomorrow. Option three: Done here. For every option: ${unchecked}`,
    );
  });

  it("cuts a long brief, never an option or what it does outside the thread", () => {
    const long = spokenCard(
      voiceCard({
        brief: {
          status: "ready",
          brief: voiceBrief(SLACK_OPTIONS, "The checks passed. ".repeat(100)),
        },
      }),
    );
    assert.isAtMost(long.length, 1_400);
    assert.isTrue(
      long.endsWith(
        `The checks passed. Option one: Merge it. Option two: Post the update. ${POSTS}`,
      ),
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

describe("making sure Claude's result is said", () => {
  it("counts the voice as saying the result once its words overlap the result's, beyond filler", () => {
    assert.isTrue(startedSaying("Merging the fix.", " Merging"));
    assert.isTrue(startedSaying("Snoozing until Monday at 9 a.m.", " Okay, snoozing"));
    assert.isFalse(startedSaying("Skipping this one for now.", " Next card coming up."));
    assert.isFalse(startedSaying("Sending that.", " And the"));
  });

  it("asks for the result word for word, unchanged, even after the voice's own guess", () => {
    assert.isTrue(
      resultReadContent("Merging the fix.").endsWith(
        "word for word, exactly as written, adding and dropping nothing, even if you already said something like it: Merging the fix.",
      ),
    );
  });

  it("reads a result the voice never said at the start of the next card, not after it", () => {
    assert.isTrue(
      cardReadContent(
        "Fix the login redirect loop.",
        "new",
        "Settling this thread as is.",
      ).endsWith(
        "adding and dropping nothing: Settling this thread as is. Fix the login redirect loop.",
      ),
    );
    assert.isTrue(
      cardReadContent("Fix the login redirect loop.", "new").endsWith(
        "adding and dropping nothing: Fix the login redirect loop.",
      ),
    );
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

describe("factory cards for the ear", () => {
  it("reads a split's tasks and options, and offers a typed answer for the lead", () => {
    assert.strictEqual(
      spokenCard(voiceSplitCard()),
      "Billing revamp. Start Billing revamp? 2 tasks. 2 tasks: Add the invoice table; Speed up the ledger query. Option one: Start. Starts workers on these tasks. Option two: Start as full stop. Option three: Ask the lead to redo the split. Option four: Cancel. Or say what the lead should change.",
    );
  });

  it("reads the lead's split summary, what it leaves out and its risk, before the tasks", () => {
    const split = {
      ...voiceSplitCard(),
      body: "Covers invoices. Leaves out **refunds**: they need a ledger change first. Risk: a migration on the live invoices table.",
    };
    assert.strictEqual(
      spokenCard(split),
      "Billing revamp. Start Billing revamp? 2 tasks. Covers invoices. Leaves out refunds: they need a ledger change first. Risk: a migration on the live invoices table. 2 tasks: Add the invoice table; Speed up the ledger query. Option one: Start. Starts workers on these tasks. Option two: Start as full stop. Option three: Ask the lead to redo the split. Option four: Cancel. Or say what the lead should change.",
    );
  });

  it("reads a merge card without its link", () => {
    assert.strictEqual(
      spokenCard(voiceFactoryCard()),
      "Billing revamp, Export invoices as CSV. Merge Export invoices as CSV? Review passed and checks are green. Adds the CSV export. Option one: Merge. The lead merges the pull request, then checks it after merge. Option two: Hold. Leaves the pull request open. Bring the card back from the factory board.",
    );
  });

  it("follows a factory card like a thread's, by its ask", () => {
    const merge = voiceFactoryCard();
    const login = voiceCard();
    assert.deepStrictEqual(followLine(login, [merge, login]), { kind: "same", card: login });
    assert.deepStrictEqual(followLine(null, [merge, login]), { kind: "new", card: merge });
    assert.strictEqual(followLine(merge, [merge, login]).kind, "same");
    const changed = { ...merge, cardKey: "factory-ask:merge|2026-12-10T15:00:00.000Z" };
    assert.deepStrictEqual(followLine(merge, [changed]), { kind: "update", card: changed });
    assert.deepStrictEqual(followLine(merge, [login]), { kind: "new", card: login });
  });
});
