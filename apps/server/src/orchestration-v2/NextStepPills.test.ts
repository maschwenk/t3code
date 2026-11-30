import { assert, describe, it } from "@effect/vitest";

import { nextStepOutcomeForMessage } from "./NextStepPills.ts";

const pills = [
  { label: "Push and open draft PR", message: "push and open a draft PR", detail: "" },
  { label: "Show me the diff", message: "show me the diff first", detail: "" },
];

describe("nextStepOutcomeForMessage", () => {
  it("counts a pill sent as offered, or lightly edited, as that pill", () => {
    assert.deepEqual(nextStepOutcomeForMessage(pills, "push and open a draft PR"), {
      kind: "pill",
      pillIndex: 0,
      text: "push and open a draft PR",
      editRatio: 0,
    });
    const edited = nextStepOutcomeForMessage(pills, "push and open a draft PR against main");
    assert.equal(edited.kind, "pill");
    if (edited.kind === "pill") {
      assert.equal(edited.pillIndex, 0);
      assert.isAbove(edited.editRatio, 0);
    }
  });

  it("keeps anything else as the text the user typed", () => {
    assert.deepEqual(nextStepOutcomeForMessage(pills, "no, rebase on main first"), {
      kind: "typed",
      text: "no, rebase on main first",
    });
    assert.deepEqual(nextStepOutcomeForMessage([], "yes"), { kind: "typed", text: "yes" });
  });
});
