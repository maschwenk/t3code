import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveNextStepRow } from "./nextStepPills.logic";

const push = { label: "Push and open draft PR", message: "push it", detail: "Pushes the branch." };
const diff = { label: "Show me the diff", message: "show the diff", detail: "" };
const ready = { runId: RunId.make("run-1"), status: "ready" as const, pills: [push, diff] };
const base = {
  runEnded: true,
  blocked: false,
  offer: ready,
  draft: "",
  heldPill: null,
  settled: false,
  snoozed: false,
};

describe("resolveNextStepRow", () => {
  it("shows the model's pills, then Settle and Snooze, under an empty box after a run ends", () => {
    expect(resolveNextStepRow(base)).toEqual({
      pills: [push, diff],
      showSettle: true,
      showSnooze: true,
      detail: null,
    });
  });

  it("shows only Settle and Snooze while the model works, and leaves out the one already done", () => {
    expect(
      resolveNextStepRow({ ...base, offer: { ...ready, status: "pending" }, settled: true }),
    ).toEqual({ pills: [], showSettle: false, showSnooze: true, detail: null });
    expect(resolveNextStepRow({ ...base, offer: null, settled: true, snoozed: true })).toBeNull();
  });

  it("hides while a run is going, something else owns the composer, or the user typed", () => {
    expect(resolveNextStepRow({ ...base, runEnded: false })).toBeNull();
    expect(resolveNextStepRow({ ...base, blocked: true })).toBeNull();
    expect(resolveNextStepRow({ ...base, draft: "rebase first" })).toBeNull();
  });

  it("keeps the row with the held pill's detail until its text in the box is edited", () => {
    expect(resolveNextStepRow({ ...base, draft: "push it", heldPill: push })?.detail).toBe(
      "Pushes the branch.",
    );
    expect(resolveNextStepRow({ ...base, draft: "push it to main", heldPill: push })).toBeNull();
    // A pill from an earlier run's offer no longer holds the row.
    expect(
      resolveNextStepRow({
        ...base,
        offer: { ...ready, pills: [diff] },
        draft: "push it",
        heldPill: push,
      }),
    ).toBeNull();
  });
});
