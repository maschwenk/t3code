import { MessageId, RunId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { cleanNextStepPills, nextStepsSubject } from "./nextStepsSubject.ts";

const RUN_ID = RunId.make("run:current");
const EARLIER_RUN_ID = RunId.make("run:earlier");
const OLDEST_RUN_ID = RunId.make("run:oldest");
const REQUEST_ID = MessageId.make("message:request");
const run: Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "userMessageId"> = {
  id: RUN_ID,
  status: "completed",
  startedAt: DateTime.makeUnsafe("2026-11-30T12:00:00.000Z"),
  userMessageId: REQUEST_ID,
};

function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  options: {
    runId?: RunId;
    createdBy?: "user" | "agent";
    streaming?: boolean;
    scheduled?: boolean;
  } = {},
) {
  return {
    id: MessageId.make(id),
    runId: options.runId ?? RUN_ID,
    role,
    text,
    streaming: options.streaming ?? false,
    createdBy: options.createdBy ?? (role === "user" ? "user" : "agent"),
    ...(options.scheduled ? { scheduledTaskId: ScheduledTaskId.make("task:digest") } : {}),
  } as const;
}

const subjectOf = (
  overrides: Partial<typeof run>,
  messages: ReadonlyArray<ReturnType<typeof message>>,
  error: string | null = null,
) =>
  nextStepsSubject({
    run: { ...run, ...overrides },
    title: "Email digest",
    messages,
    earlierRunIds: [EARLIER_RUN_ID, OLDEST_RUN_ID],
    error,
  });

describe("nextStepsSubject", () => {
  it("reads the request, the user's messages during the run, the last finished reply, and up to three earlier typed messages newest first", () => {
    const subject = subjectOf({}, [
      message("message:oldest-a", "user", "check my email", { runId: OLDEST_RUN_ID }),
      message("message:oldest-b", "user", "only work email", { runId: OLDEST_RUN_ID }),
      message("message:digest", "user", "Run the email digest", {
        runId: EARLIER_RUN_ID,
        scheduled: true,
      }),
      message("message:earlier-a", "user", "mark the posthog one read", { runId: EARLIER_RUN_ID }),
      message("message:earlier-b", "user", "is my linkedin", { runId: EARLIER_RUN_ID }),
      message("message:request", "user", "reply to megan that the form is done"),
      message("message:steer", "user", "keep it short"),
      message("message:progress", "assistant", "Opening the thread."),
      message("message:final", "assistant", 'Here is a draft. Say "send" and I\'ll send it.'),
      message("message:streaming", "assistant", "Sending", { streaming: true }),
    ]);
    assert.deepEqual(subject, {
      title: "Email digest",
      requestOrigin: "user",
      request: "reply to megan that the form is done",
      steering: ["keep it short"],
      outcome: "completed",
      reply: 'Here is a draft. Say "send" and I\'ll send it.',
      error: null,
      earlierRequests: ["is my linkedin", "mark the posthog one read", "only work email"],
    });
  });

  it("names who started the run", () => {
    const final = message("message:final", "assistant", "CI passed. Want me to merge it?");
    assert.equal(
      subjectOf({}, [
        message("message:request", "user", "Background task finished.", { createdBy: "agent" }),
        final,
      ])?.requestOrigin,
      "automated",
    );
    assert.equal(
      subjectOf({}, [message("message:request", "user", "Check CI", { scheduled: true }), final])
        ?.requestOrigin,
      "scheduled",
    );
  });

  it("offers pills after failed and stopped runs, even without a reply", () => {
    const request = message("message:request", "user", "run the tests");
    const failed = subjectOf({ status: "failed" }, [request], "Rate limit reached");
    assert.equal(failed?.outcome, "failed");
    assert.equal(failed?.error, "Rate limit reached");
    assert.isNull(failed?.reply);
    assert.equal(subjectOf({ status: "interrupted" }, [request])?.outcome, "stopped");
  });

  it("skips runs still going, runs that never started, and completed runs with no finished reply", () => {
    const messages = [
      message("message:request", "user", "run the tests"),
      message("message:final", "assistant", "Running", { streaming: true }),
    ];
    assert.isNull(subjectOf({}, messages));
    assert.isNull(subjectOf({ status: "running" }, messages));
    assert.isNull(subjectOf({ status: "cancelled", startedAt: null }, messages));
  });
});

describe("cleanNextStepPills", () => {
  it("drops filler, blanks, and duplicates, shortens long labels, and keeps at most four", () => {
    const pill = (label: string, message = label) => ({ label, message, detail: " Pushes  it. " });
    const cleaned = cleanNextStepPills([
      pill("Continue"),
      pill("Push and open draft PR", "push and open a draft pr"),
      pill("push and open draft pr", "push it"),
      pill("  ", "blank label"),
      pill("Run the full test suite on every package and report back", "run all tests"),
      pill("Snooze"),
      pill("Show the diff"),
      pill("Merge it"),
      pill("Deploy it"),
    ]);
    assert.deepEqual(
      cleaned.map((entry) => entry.label),
      [
        "Push and open draft PR",
        "Run the full test suite on every package and…",
        "Show the diff",
        "Merge it",
      ],
    );
    assert.equal(cleaned[0]?.detail, "Pushes it.");
  });
});
