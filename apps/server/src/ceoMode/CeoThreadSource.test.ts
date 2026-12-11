import { assert, describe, it } from "@effect/vitest";

import { changesShell } from "./CeoThreadSource.ts";

describe("the thread events CEO mode rereads a thread on", () => {
  it("rereads a thread when its runs, questions, plan, settle or background work change", () => {
    for (const type of [
      "thread.settled",
      "thread.snoozed",
      "run.updated",
      "runtime-request.updated",
      "plan.updated",
      "subagent.updated",
      "provider-thread.updated",
    ] as const) {
      assert.isTrue(changesShell(type), type);
    }
  });

  it("skips transcript updates, which stream in while a thread runs and change no card", () => {
    for (const type of ["message.updated", "turn-item.updated", "node.updated"] as const) {
      assert.isFalse(changesShell(type), type);
    }
  });
});
