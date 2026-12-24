import { CEO_OPTION_LABEL_MAX_LENGTH } from "@t3tools/contracts/ceoMode";
import { RunId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as NextStepPills from "../orchestration-v2/NextStepPills.ts";
import * as AlertText from "../push/alertText.ts";
import { BriefWriter, clipOptionLabel, makeSummaryWriter } from "./BriefWriter.ts";
import { threadShell } from "./testkit.ts";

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

describe("the built-in summary writer", () => {
  const layer = Layer.effect(
    BriefWriter,
    makeSummaryWriter.pipe(Effect.map((write) => BriefWriter.of({ write }))),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          AlertText.AlertText,
          AlertText.AlertText.of({
            prepare: () => Effect.void,
            completionSummary: () => Effect.succeed("The release note is drafted."),
            requestText: () => Effect.undefined,
          }),
        ),
        Layer.succeed(
          NextStepPills.NextStepPills,
          NextStepPills.NextStepPills.of({
            subscribe: () => Stream.empty,
            prepare: () => Effect.void,
            awaitPills: () =>
              Effect.succeed([
                {
                  label: "Post the release note",
                  message: "Post the release note in the team channel.",
                  detail: "Posts the drafted note.",
                },
              ]),
            currentPill: () => Effect.undefined,
          }),
        ),
      ),
    ),
  );

  it.effect(
    "says it did not check what an option does outside the thread, rather than claim it does nothing",
    () =>
      Effect.gen(function* () {
        const writer = yield* BriefWriter;
        const thread = threadShell("a");
        const written = yield* writer.write({
          thread,
          reason: "finished",
          briefKey: "run:a|-|-|active",
          runId: RunId.make("run:a"),
          question: null,
          modelSelection: thread.modelSelection,
          settledSignal: null,
        });
        assert.deepStrictEqual(
          written.content.options.map((option) => [option.label, option.outsideEffect]),
          [
            [
              "Post the release note",
              "Not checked: written from the run summary, so what this does outside the thread is unknown.",
            ],
          ],
        );
      }).pipe(Effect.provide(layer)),
  );
});
