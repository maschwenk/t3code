import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SNOOZE_PRESETS } from "@t3tools/contracts/settings";
import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DirectPushQuickReplyAction } from "@t3tools/contracts/directPush";
import type {
  OrchestrationV2Run,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import {
  completionQuickReplies,
  questionQuickReplies,
  quickReplyCommand,
  snoozeUntilTomorrow,
} from "./quickReplies.ts";

const RUN_ID = RunId.make("run-1");
const REQUEST_ID = RuntimeRequestId.make("request-1");

const pill = (label: string) => ({ label, message: `${label}, please.`, detail: "" });

const question = (
  overrides: Partial<OrchestrationV2UserInputQuestion> = {},
): OrchestrationV2UserInputQuestion => ({
  id: "deploy",
  header: "Deploy",
  question: "Deploy now?",
  options: [
    { label: "Yes", description: "Ship it" },
    { label: "Wait", description: "Hold until Monday", value: "wait-monday" },
  ],
  ...overrides,
});

describe("completion buttons", () => {
  it("offers at most three pills, then Settle, Snooze and a reply field", () => {
    const replies = completionQuickReplies({
      key: "alert-1",
      runId: RUN_ID,
      pills: ["Merge it", "Run the tests", "Open a PR", "Write docs"].map(pill),
    });
    assert.deepStrictEqual(
      replies.buttons.map((button) => [button.id, button.title, button.textInput !== undefined]),
      [
        ["pill.0", "Merge it", false],
        ["pill.1", "Run the tests", false],
        ["pill.2", "Open a PR", false],
        ["settle", "Settle", false],
        ["snooze", "Snooze until tomorrow", false],
        ["reply", "Reply…", true],
      ],
    );
  });

  it("still offers Settle, Snooze and Reply when the pills did not come in time", () => {
    const replies = completionQuickReplies({ key: "alert-1", runId: RUN_ID, pills: [] });
    assert.deepStrictEqual(
      replies.buttons.map((button) => button.id),
      ["settle", "snooze", "reply"],
    );
  });
});

describe("question buttons", () => {
  it("turns a lone single-choice question's options into buttons, plus Other", () => {
    const replies = questionQuickReplies({
      key: "alert-2",
      requestId: REQUEST_ID,
      questions: [question()],
    });
    assert.deepStrictEqual(replies?.questionId, "deploy");
    assert.deepStrictEqual(
      replies?.buttons.map((button) => button.title),
      ["Yes", "Wait", "Other…"],
    );
  });

  it("leaves out Other when the question takes no typed answer", () => {
    const replies = questionQuickReplies({
      key: "alert-2",
      requestId: REQUEST_ID,
      questions: [question({ allowCustomAnswer: false })],
    });
    assert.deepStrictEqual(
      replies?.buttons.map((button) => button.id),
      ["choice.0", "choice.1"],
    );
  });

  it("opens the app for questions a notification can't answer in one tap", () => {
    const several = questionQuickReplies({
      key: "alert-2",
      requestId: REQUEST_ID,
      questions: [question(), question({ id: "second" })],
    });
    const multiSelect = questionQuickReplies({
      key: "alert-2",
      requestId: REQUEST_ID,
      questions: [question({ multiSelect: true })],
    });
    const tooMany = questionQuickReplies({
      key: "alert-2",
      requestId: REQUEST_ID,
      questions: [
        question({
          options: ["a", "b", "c", "d", "e"].map((label) => ({ label, description: label })),
        }),
      ],
    });
    assert.isUndefined(several);
    assert.isUndefined(multiSelect);
    assert.isUndefined(tooMany);
  });
});

describe("snoozeUntilTomorrow", () => {
  const evening = DateTime.makeZonedUnsafe(Date.parse("2026-11-30T23:30:00.000Z"), {
    timeZone: "America/New_York",
  });

  it("wakes at the user's tomorrow preset in the computer's time zone", () => {
    assert.equal(
      snoozeUntilTomorrow([{ kind: "at", day: "tomorrow", time: "07:30" }], evening),
      "2026-12-01T12:30:00.000Z",
    );
  });

  it("falls back to 9 AM without a tomorrow preset", () => {
    assert.equal(
      snoozeUntilTomorrow(
        DEFAULT_SNOOZE_PRESETS.filter((preset) => preset.kind === "after"),
        evening,
      ),
      "2026-12-01T14:00:00.000Z",
    );
  });
});

describe("quickReplyCommand", () => {
  const THREAD_ID = ThreadId.make("thread-1");
  const tap = (action: DirectPushQuickReplyAction) => ({
    threadId: THREAD_ID,
    key: "alert-1",
    action,
  });
  const run = (
    id: string,
    ordinal: number,
    status: OrchestrationV2Run["status"] = "completed",
    startedAt: OrchestrationV2Run["startedAt"] = DateTime.makeUnsafe("2026-11-30T15:00:00.000Z"),
  ) => ({ id: RunId.make(id), ordinal, status, startedAt });
  const endedRun = [run("run-1", 1)];

  it("sends the tapped pill as the user's own message, from the phone", () => {
    const command = quickReplyCommand(tap({ kind: "pill", runId: RUN_ID, index: 0 }), {
      runs: endedRun,
      pill: pill("Merge it"),
    });
    assert.deepInclude(command, {
      type: "message.dispatch",
      text: "Merge it, please.",
      createdBy: "user",
      creationSource: "mobile",
    });
  });

  it("does nothing once the thread has a newer run, so an old alert can't resend", () => {
    const moved = [run("run-1", 1), run("run-2", 2, "running")];
    assert.isNull(
      quickReplyCommand(tap({ kind: "reply", runId: RUN_ID, text: "ship it" }), { runs: moved }),
    );
    assert.isNull(quickReplyCommand(tap({ kind: "settle", runId: RUN_ID }), { runs: moved }));
    assert.isNull(
      quickReplyCommand(tap({ kind: "pill", runId: RUN_ID, index: 0 }), {
        runs: endedRun,
        pill: undefined,
      }),
    );
  });

  it("settles against the newest run even when a steered message left one that never started", () => {
    const steered = [run("run-1", 1), run("run-2", 2, "cancelled", null)];
    assert.deepInclude(
      quickReplyCommand(tap({ kind: "settle", runId: RUN_ID }), { runs: steered }),
      {
        type: "thread.settle",
        expectedLatestRunId: RunId.make("run-2"),
      },
    );
  });

  it("answers a question with the option's value, or its label when it has none", () => {
    const pending = { pending: true, questions: [question()] };
    const answers = [0, 1].map((index) => {
      const command = quickReplyCommand(
        tap({ kind: "choice", requestId: REQUEST_ID, questionId: "deploy", index }),
        { question: pending },
      );
      return command?.type === "runtime-request.respond" ? command.answers : null;
    });
    assert.deepStrictEqual(answers, [{ deploy: "Yes" }, { deploy: "wait-monday" }]);
  });

  it("ignores taps on a question that was already answered or takes no typed answer", () => {
    const answered = { pending: false, questions: [question()] };
    assert.isNull(
      quickReplyCommand(
        tap({ kind: "choice", requestId: REQUEST_ID, questionId: "deploy", index: 0 }),
        { question: answered },
      ),
    );
    const noTyping = { pending: true, questions: [question({ allowCustomAnswer: false })] };
    assert.isNull(
      quickReplyCommand(
        tap({ kind: "answer", requestId: REQUEST_ID, questionId: "deploy", text: "maybe" }),
        { question: noTyping },
      ),
    );
  });
});
