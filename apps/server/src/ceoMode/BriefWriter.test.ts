import { CEO_OPTION_LABEL_MAX_LENGTH } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { clipOptionLabel } from "./BriefWriter.ts";

describe("option labels from next-step pills", () => {
  it("keeps a label that fits the card's button, with its spacing tidied", () => {
    assert.strictEqual(clipOptionLabel("  Merge the\n fix  "), "Merge the fix");
  });

  it("cuts a long label at a word and marks the cut", () => {
    const clipped = clipOptionLabel(
      "Rebase onto main, rerun the flaky upload test, then merge the pull request",
    );
    assert.strictEqual(clipped, "Rebase onto main, rerun the flaky upload test,…");
    assert.isAtMost(clipped.length, CEO_OPTION_LABEL_MAX_LENGTH);
  });

  it("cuts mid-word when the label has no space near the limit", () => {
    const clipped = clipOptionLabel(`Run ${"x".repeat(80)}`);
    assert.strictEqual(clipped.length, CEO_OPTION_LABEL_MAX_LENGTH);
    assert.isTrue(clipped.startsWith("Run xxx") && clipped.endsWith("x…"));
  });
});
