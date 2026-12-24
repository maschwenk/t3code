import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

import { cleanSummary, requestAlertText } from "./alertText.ts";

// Only the fields the alert reads; the rest of a stored turn item doesn't matter here.
const item = (fields: Record<string, unknown>) => fields as unknown as OrchestrationV2TurnItem;

const question = (text: string) => ({
  id: text,
  header: "Choice",
  question: text,
  options: [{ label: "Yes", description: "Yes" }],
});

describe("requestAlertText", () => {
  it("shows the question, and counts the ones after it", () => {
    assert.equal(
      requestAlertText(item({ type: "user_input_request", questions: [question("Merge it?")] })),
      "Merge it?",
    );
    assert.equal(
      requestAlertText(
        item({
          type: "user_input_request",
          questions: [question("Merge it?"), question("Deploy?"), question("Tag it?")],
        }),
      ),
      "Merge it? (+2 more)",
    );
  });

  it("says what an approval would do, and names the app that asks", () => {
    assert.equal(
      requestAlertText(
        item({ type: "approval_request", requestKind: "command", prompt: "pnpm   test\n--run" }),
      ),
      "Run: pnpm test --run",
    );
    assert.equal(
      requestAlertText(
        item({
          type: "approval_request",
          requestKind: "mcp-elicitation",
          appName: "Linear",
          prompt: "Create the issue?",
        }),
      ),
      "Linear: Create the issue?",
    );
    assert.isUndefined(
      requestAlertText(item({ type: "approval_request", requestKind: "command" })),
    );
  });
});

describe("cleanSummary", () => {
  it("drops the quotes and markdown models add, and caps the length", () => {
    assert.equal(cleanSummary('"Merged **#42**; `main` is green."'), "Merged #42; main is green.");
    assert.isUndefined(cleanSummary("  "));
    assert.isAtMost(cleanSummary("word ".repeat(80))?.length ?? 0, 180);
  });
});
