import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { awaitRequestCard } from "./requestCard.ts";

// Mirrors the order adapters save a question: the pending request first, its card a moment later.
const readsUntilCard = (cardOnRead: number, status = "pending") => {
  let reads = 0;
  const read = Effect.sync(() => {
    reads += 1;
    return { request: { status }, item: reads >= cardOnRead ? "card" : undefined };
  });
  return { read, reads: () => reads };
};

describe("awaitRequestCard", () => {
  it.effect("waits for a question card saved just after its request", () =>
    Effect.gen(function* () {
      const { read, reads } = readsUntilCard(3);
      const waiting = yield* awaitRequestCard(read).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const context = yield* Fiber.join(waiting);
      assert.strictEqual(context.item, "card");
      assert.strictEqual(reads(), 3);
    }),
  );

  it.effect("gives up after two seconds when the card never arrives", () =>
    Effect.gen(function* () {
      const { read, reads } = readsUntilCard(Number.POSITIVE_INFINITY);
      const waiting = yield* awaitRequestCard(read).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const context = yield* Fiber.join(waiting);
      assert.isUndefined(context.item);
      assert.strictEqual(reads(), 41);
    }),
  );

  it.effect("does not wait for a request that is no longer pending", () =>
    Effect.gen(function* () {
      const { read, reads } = readsUntilCard(Number.POSITIVE_INFINITY, "resolved");
      const context = yield* awaitRequestCard(read);
      assert.isUndefined(context.item);
      assert.strictEqual(reads(), 1);
    }),
  );
});
