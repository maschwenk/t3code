import type { CeoBrief } from "@t3tools/contracts/ceoMode";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as CeoStore from "./CeoStore.ts";

const layer = CeoStore.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

const THREAD = ThreadId.make("thread:a");

const brief = (briefKey: string, headline: string): CeoBrief => ({
  verdict: "decide",
  confidence: "medium",
  headline,
  needs: "Pick the next step.",
  pendingQuestion: null,
  options: [
    {
      label: "Merge it",
      messageToThread: "merge the PR",
      after: "keep",
      snoozeUntil: null,
      outsideEffect: null,
    },
  ],
  recommended: 0,
  spokenText: headline,
  snoozeUntil: null,
  wakeReason: null,
  looseEnds: [],
  factsDigest: "",
  unverified: [],
  threadId: THREAD,
  briefKey,
  fromRunId: RunId.make("run:a"),
  writtenAt: "2026-12-10T15:00:00.000Z",
  writer: { kind: "summary", modelSelection: null, durationMs: 1_200 },
});

describe("CeoStore", () => {
  it.effect("returns a cached brief only for the thread state it was written for", () =>
    Effect.gen(function* () {
      const store = yield* CeoStore.CeoStore;
      yield* store.putBrief(brief("run:a|-|-|active", "The fix is ready to merge."));
      const cached = yield* store.getBrief(THREAD, "run:a|-|-|active");
      assert.strictEqual(Option.getOrNull(cached)?.headline, "The fix is ready to merge.");
      // A new run is a new state: the old brief no longer answers for it.
      assert.isTrue(Option.isNone(yield* store.getBrief(THREAD, "run:a2|-|-|active")));

      yield* store.putBrief(brief("run:a2|-|-|active", "CI failed after the merge."));
      assert.isTrue(Option.isNone(yield* store.getBrief(THREAD, "run:a|-|-|active")));
      assert.strictEqual(
        Option.getOrNull(yield* store.getBrief(THREAD, "run:a2|-|-|active"))?.headline,
        "CI failed after the merge.",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "reads back a brief cached before options said what they do outside the thread, so it is not written again",
    () =>
      Effect.gen(function* () {
        const store = yield* CeoStore.CeoStore;
        const sql = yield* SqlClient.SqlClient;
        yield* store.putBrief(brief("run:a|-|-|active", "The fix is ready to merge."));
        // The row as a server from before the field cached it.
        yield* sql`UPDATE ceo_briefs SET brief_json = replace(brief_json, ',"outsideEffect":null', '')`;
        const [row] = yield* sql<{
          readonly brief_json: string;
        }>`SELECT brief_json FROM ceo_briefs`;
        assert.notInclude(row?.brief_json ?? "", "outsideEffect");

        const cached = yield* store.getBrief(THREAD, "run:a|-|-|active");
        assert.deepStrictEqual(
          Option.getOrNull(cached)?.options.map((option) => option.outsideEffect),
          [null],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("remembers settled threads the user chose to leave settled", () =>
    Effect.gen(function* () {
      const store = yield* CeoStore.CeoStore;
      yield* store.confirmSettled(THREAD, "run:a|-|-|settled", "2026-12-10T15:00:00.000Z");
      assert.deepStrictEqual([...(yield* store.confirmedSettles)], [[THREAD, "run:a|-|-|settled"]]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "adds up each day and keeps the best day for each record, the earlier one on ties",
    () =>
      Effect.gen(function* () {
        const store = yield* CeoStore.CeoStore;
        const at = "2026-12-10T15:00:00.000Z";
        yield* store.addToDay(
          "2026-12-08",
          { peakWorking: 6, workingMs: 3_600_000, bestStreak: 4 },
          at,
        );
        yield* store.addToDay("2026-12-09", { peakWorking: 9, workingMs: 1_800_000 }, at);
        yield* store.addToDay("2026-12-10", { peakWorking: 4, workingMs: 1_800_000 }, at);
        yield* store.addToDay("2026-12-10", { peakWorking: 9, workingMs: 3_600_000 }, at);
        yield* store.addToDay("2026-12-10", { cardsAnswered: 1, bestStreak: 2 }, at);
        yield* store.addToDay("2026-12-10", { cardsAnswered: 1, bestStreak: 1 }, at);

        const { today, records } = yield* store.days("2026-12-10");
        assert.deepStrictEqual(today, {
          day: "2026-12-10",
          peakWorking: 9,
          workingHours: 1.5,
          cardsAnswered: 2,
          bestStreak: 2,
        });
        assert.deepStrictEqual(records, {
          peakWorking: { value: 9, day: "2026-12-09" },
          workingHours: { value: 1.5, day: "2026-12-10" },
          bestStreak: { value: 4, day: "2026-12-08" },
        });
      }).pipe(Effect.provide(layer)),
  );

  it.effect("starts a day with nothing counted", () =>
    Effect.gen(function* () {
      const store = yield* CeoStore.CeoStore;
      const { today, records } = yield* store.days("2026-12-10");
      assert.strictEqual(today.cardsAnswered, 0);
      assert.isNull(records.peakWorking);
    }).pipe(Effect.provide(layer)),
  );
});
