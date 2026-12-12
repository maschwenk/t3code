import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as CeoVoiceStore from "./CeoVoiceStore.ts";
import {
  capReached,
  openSessionSeconds,
  roundUsd,
  secondsLeftToday,
  voiceCostUsd,
} from "./voiceCost.ts";

const layer = CeoVoiceStore.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);
const AT = "2026-12-10T15:00:00.000Z";

describe("the daily voice cap", () => {
  it("allows 400 minutes a day at $20, and stops a few seconds early to leave room for the close", () => {
    assert.closeTo(
      secondsLeftToday({ closedSeconds: 0, openSeconds: 0, capUsd: 20 }),
      24_000,
      1e-6,
    );
    assert.isFalse(capReached({ closedSeconds: 23_000, openSeconds: 996, capUsd: 20 }));
    assert.isTrue(capReached({ closedSeconds: 23_000, openSeconds: 997.5, capUsd: 20 }));
    assert.isTrue(capReached({ closedSeconds: 25_000, openSeconds: 0, capUsd: 20 }));
    assert.isTrue(capReached({ closedSeconds: 0, openSeconds: 0, capUsd: 0 }));
    assert.strictEqual(roundUsd(voiceCostUsd(24_000)), 20);
  });

  it("counts an open session by the wall clock between the endpoint's usage reports", () => {
    const startedAtMs = 1_000_000;
    assert.strictEqual(
      openSessionSeconds({ startedAtMs, nowMs: startedAtMs + 40_000, reportedSeconds: 30 }),
      40,
    );
    assert.strictEqual(
      openSessionSeconds({ startedAtMs, nowMs: startedAtMs + 40_000, reportedSeconds: 45 }),
      45,
    );
  });
});

describe("CeoVoiceStore", () => {
  it.effect("adds each closed session to its day", () =>
    Effect.gen(function* () {
      const store = yield* CeoVoiceStore.CeoVoiceStore;
      yield* store.addSession("2026-12-10", 61.5, AT);
      yield* store.addSession("2026-12-10", 30, AT);
      yield* store.addSession("2026-12-11", 12, AT);
      yield* store.addSession("2026-12-11", -4, AT);
      assert.deepStrictEqual(yield* store.day("2026-12-10"), {
        day: "2026-12-10",
        seconds: 91.5,
        sessions: 2,
      });
      assert.deepStrictEqual(yield* store.day("2026-12-11"), {
        day: "2026-12-11",
        seconds: 12,
        sessions: 2,
      });
      assert.deepStrictEqual(yield* store.day("2026-12-12"), {
        day: "2026-12-12",
        seconds: 0,
        sessions: 0,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("counts an unreadable day as spent, so a broken table cannot lift the cap", () =>
    Effect.gen(function* () {
      const store = yield* CeoVoiceStore.CeoVoiceStore;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE ceo_voice_days`;
      // Saving a session's time fails quietly rather than failing the hang-up.
      yield* store.addSession("2026-12-10", 60, AT);
      const day = yield* store.day("2026-12-10");
      assert.isTrue(capReached({ closedSeconds: day.seconds, openSeconds: 0, capUsd: 20 }));
    }).pipe(Effect.provide(layer)),
  );
});
