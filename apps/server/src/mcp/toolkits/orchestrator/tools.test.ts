import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("tells agents how to end a schedule and report it in local time", () => {
  const description = OrchestratorToolkit.tools.schedule_task.description ?? "";
  expect(description).toContain("STRUCTURED OBJECT");
  expect(description).toContain("nextRunLocal");
  expect(description).toContain("endsAfterMs");
});

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
  // Strict-schema clients send null for fields an action leaves unused.
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", icon: null }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "set_icon", icon: null }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "set_icon" }))).toBe(true);
  expect(
    Exit.isFailure(
      decode({ action: "rename", title: "New", icon: { kind: "emoji", value: "🚀" } }),
    ),
  ).toBe(true);
});
