import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as NextStepOffers from "./NextStepOffers.ts";

const layer = NextStepOffers.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const HOME = ProjectId.make("project:home");
const OTHER = ProjectId.make("project:other");
const pill = (label: string) => ({ label, message: label.toLowerCase(), detail: "" });

const offer = (
  run: string,
  projectId: ProjectId,
  createdAt: string,
  labels: ReadonlyArray<string>,
) => ({
  runId: RunId.make(run),
  threadId: ThreadId.make(`thread:${run}`),
  projectId,
  threadTitle: `Thread ${run}`,
  createdAt,
  status: "ready" as const,
  pills: labels.map(pill),
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku-5-5" },
  durationMs: 1_200,
  error: null,
});

describe("NextStepOfferLog", () => {
  it.effect("keeps the first thing the user did with an offer", () =>
    Effect.gen(function* () {
      const log = yield* NextStepOffers.NextStepOfferLog;
      const record = offer("run:a", HOME, "2026-11-30T10:00:00.000Z", ["Push it"]);
      yield* log.record(record);
      assert.isTrue(Option.isSome(yield* log.openOffer(record.threadId)));

      yield* log.recordOutcome(record.runId, { kind: "settled" }, "2026-11-30T10:01:00.000Z");
      yield* log.recordOutcome(
        record.runId,
        { kind: "typed", text: "actually wait" },
        "2026-11-30T10:02:00.000Z",
      );
      assert.isTrue(Option.isNone(yield* log.openOffer(record.threadId)));
      const [example] = yield* log.examples({
        projectId: HOME,
        before: DateTime.makeUnsafe("2026-11-30T11:00:00.000Z"),
        limit: 10,
      });
      assert.equal(example?.action, "settled the thread instead");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "teaches from the project's answered offers first, then other projects', and counts a day-old unanswered offer as ignored",
    () =>
      Effect.gen(function* () {
        const log = yield* NextStepOffers.NextStepOfferLog;
        const home = offer("run:home", HOME, "2026-11-29T09:00:00.000Z", ["Merge it", "Deploy it"]);
        const other = offer("run:other", OTHER, "2026-11-30T09:00:00.000Z", ["Retry"]);
        const stale = offer("run:stale", OTHER, "2026-11-28T09:00:00.000Z", ["Show logs"]);
        const waiting = offer("run:waiting", HOME, "2026-11-30T09:30:00.000Z", ["Rebase"]);
        for (const entry of [home, other, stale, waiting]) yield* log.record(entry);
        yield* log.recordOutcome(
          home.runId,
          { kind: "pill", pillIndex: 1, text: "deploy it to staging", editRatio: 0.3 },
          "2026-11-29T09:05:00.000Z",
        );
        yield* log.recordOutcome(
          other.runId,
          { kind: "typed", text: "no, read the error first" },
          "2026-11-30T09:01:00.000Z",
        );

        const examples = yield* log.examples({
          projectId: HOME,
          before: DateTime.makeUnsafe("2026-11-30T10:00:00.000Z"),
          limit: 10,
        });
        assert.deepEqual(examples, [
          {
            title: "Thread run:home",
            offered: ["Merge it", "Deploy it"],
            action: 'edited "Deploy it" and sent "deploy it to staging"',
          },
          {
            title: "Thread run:other",
            offered: ["Retry"],
            action: 'typed instead: "no, read the error first"',
          },
          { title: "Thread run:stale", offered: ["Show logs"], action: "ignored them" },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "logs each CEO mode card action once, already answered, so the thread's pill offer stays open",
    () =>
      Effect.gen(function* () {
        const log = yield* NextStepOffers.NextStepOfferLog;
        const pills = offer("run:pills", HOME, "2026-11-30T09:00:00.000Z", ["Rebase"]);
        yield* log.record(pills);
        const card = {
          actionId: "ceo-tap-1",
          threadId: pills.threadId,
          projectId: HOME,
          threadTitle: "Card thread",
          offeredAt: "2026-11-30T09:30:00.000Z",
          offered: [pill("Merge it"), pill("Not now")],
          modelSelection: null,
          durationMs: 900,
          outcome: { kind: "skipped" as const },
          at: "2026-11-30T09:31:00.000Z",
        };
        yield* log.recordCardOutcome(card);
        // A retried action keeps its first outcome.
        yield* log.recordCardOutcome({ ...card, outcome: { kind: "opened" } });

        assert.strictEqual(
          Option.map(yield* log.openOffer(pills.threadId), (open) => open.runId).pipe(
            Option.getOrNull,
          ),
          pills.runId,
        );
        const examples = yield* log.examples({
          projectId: HOME,
          before: DateTime.makeUnsafe("2026-11-30T10:00:00.000Z"),
          limit: 10,
        });
        assert.deepEqual(examples, [
          {
            title: "Card thread",
            offered: ["Merge it", "Not now"],
            action: "skipped it for later",
          },
        ]);
      }).pipe(Effect.provide(layer)),
  );
});
