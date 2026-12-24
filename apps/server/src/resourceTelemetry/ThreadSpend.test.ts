import { assert, describe, it } from "@effect/vitest";
import { NodeId, ProviderThreadId, ProviderTurnId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ThreadLoadTokens } from "@t3tools/contracts/resourceTelemetry";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as UsageService from "../usage/UsageService.ts";
import { createOverrideRateTable, makeListPricer, parseRateTable } from "../usage/usagePricing.ts";
import * as ThreadSpend from "./ThreadSpend.ts";
import * as ThreadSpendRecorder from "./ThreadSpendRecorder.ts";

const NOW_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-10T12:00:00.000Z"));
const MINUTE_MS = 60_000;
const CLAUDE = ProviderDriverKind.make("claudeAgent");

// LiteLLM's list prices, as the cached rate table records them.
const pricer = makeListPricer({
  rates: parseRateTable({
    "claude-opus-5-5": {
      input_cost_per_token: 4e-6,
      output_cost_per_token: 2e-5,
      cache_read_input_token_cost: 2e-7,
      cache_creation_input_token_cost: 5e-6,
      cache_creation_input_token_cost_above_1hr: 8e-6,
    },
    "gpt-6.2-sol": {
      input_cost_per_token: 2e-6,
      output_cost_per_token: 1e-5,
      cache_read_input_token_cost: 1e-7,
      input_cost_per_token_priority: 4e-6,
      output_cost_per_token_priority: 2e-5,
      cache_read_input_token_cost_priority: 2e-7,
    },
    "gemini/gemini-4-neon": { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 },
  }),
  priceOverrides: createOverrideRateTable({
    "fireworks/deepseek": {
      inputCostPerMillionTokens: 2.4,
      outputCostPerMillionTokens: 9.6,
      cacheReadCostPerMillionTokens: 0.048,
    },
  }),
  modelAliases: new Map([["opus-proxy", "claude-opus-5-5"]]),
  rateModel: (driver, model) =>
    driver === "antigravity" ? model.replace(/-xhigh$/, "") : undefined,
});

const tokens = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
  input,
  cacheRead,
  cacheWrite,
  output,
});

function request(
  threadId: string,
  providerTurnId: string,
  requestId: string,
  counted: ThreadLoadTokens,
  extra: Partial<ThreadSpendRecorder.ModelRequestUpdate> = {},
): ThreadSpendRecorder.ModelRequestUpdate {
  return {
    type: "model_request.updated",
    driver: CLAUDE,
    threadId: ThreadId.make(threadId),
    providerTurnId: ProviderTurnId.make(providerTurnId),
    requestId,
    model: "claude-opus-5-5",
    tokens: counted,
    ...extra,
  };
}

// Input counts cache reads and writes, as turn totals report it.
function turnUsage(
  own: ThreadLoadTokens,
  other?: { readonly inputTokens: number; readonly outputTokens: number },
): TurnTokenUsage {
  return {
    usageStatus: "complete",
    usageScope: "main_agent",
    hasSubagents: other !== undefined,
    inputTokens: own.input + own.cacheRead + own.cacheWrite,
    cachedInputTokens: own.cacheRead,
    cacheCreationTokens: own.cacheWrite,
    outputTokens: own.output,
    ...(other === undefined ? {} : { otherUsage: other }),
  };
}

function providerTurn(
  id: string,
  usage: TurnTokenUsage,
  span: { readonly startedMinutesAgo: number; readonly completedMinutesAgo: number },
  extra: Partial<OrchestrationV2ProviderTurn> = {},
): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(id),
    providerThreadId: ProviderThreadId.make(`provider-thread:${id}`),
    nodeId: NodeId.make(`node:${id}`),
    runAttemptId: null,
    nativeTurnRef: { driver: CLAUDE, nativeId: id, strength: "strong" },
    ordinal: 1,
    status: "completed",
    startedAt: DateTime.makeUnsafe(NOW_MS - span.startedMinutesAgo * MINUTE_MS),
    completedAt: DateTime.makeUnsafe(NOW_MS - span.completedMinutesAgo * MINUTE_MS),
    turnTokenUsage: usage,
    ...extra,
  };
}

function withSpend<A, E>(
  body: Effect.Effect<A, E, ThreadSpend.ThreadSpend>,
  seed: {
    readonly turns?: ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly providerTurn: OrchestrationV2ProviderTurn;
      readonly runModel: string | null;
    }>;
    readonly asked?: Array<readonly [number, number]>;
    readonly listPricer?: UsageService.UsageService["Service"]["listPricer"];
  } = {},
) {
  const layer = ThreadSpend.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(UsageService.UsageService)({
          listPricer: seed.listPricer ?? Effect.succeed(pricer),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          listProviderTurnsCompletedBetween: (since, until) =>
            Effect.sync(() => {
              seed.asked?.push([DateTime.toEpochMillis(since), DateTime.toEpochMillis(until)]);
              return seed.turns ?? [];
            }),
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    return yield* body.pipe(Effect.provide(layer));
  });
}

const spendOf = (threadId: string) =>
  ThreadSpend.ThreadSpend.use((spend) => spend.lastHour).pipe(
    Effect.map((spend) => spend.get(ThreadId.make(threadId))),
  );

describe("ThreadSpend", () => {
  it.effect("prices each request once from its restated usage, at each cache rate", () =>
    withSpend(
      Effect.gen(function* () {
        const recorder = yield* ThreadSpendRecorder.ThreadSpendRecorder;
        const rows = [
          {
            thread: "restated",
            // message_start, then message_delta's final output, then a snapshot repeating the start.
            updates: [
              request("restated", "t", "msg_1", tokens(3, 24_699, 11_983, 1), {
                cacheWrite1h: 11_983,
              }),
              request("restated", "t", "msg_1", tokens(3, 24_699, 11_983, 298), {
                cacheWrite1h: 11_983,
              }),
              request("restated", "t", "msg_1", tokens(3, 24_699, 11_983, 1), {
                cacheWrite1h: 11_983,
              }),
            ],
            tokens: tokens(3, 24_699, 11_983, 298),
            usd: 3 * 4e-6 + 24_699 * 2e-7 + 11_983 * 8e-6 + 298 * 2e-5,
          },
          {
            thread: "five-minute-writes",
            updates: [request("five-minute-writes", "t", "msg_2", tokens(0, 0, 1_000_000, 0))],
            tokens: tokens(0, 0, 1_000_000, 0),
            usd: 5,
          },
          {
            thread: "codex-fast",
            updates: [
              request("codex-fast", "t", "codex:1", tokens(1_000_000, 1_000_000, 0, 0), {
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-6.2-sol",
                speed: "fast",
              }),
            ],
            tokens: tokens(1_000_000, 1_000_000, 0, 0),
            usd: 4 + 0.2,
          },
          {
            thread: "alias",
            updates: [
              request("alias", "t", "msg_3", tokens(0, 0, 0, 1_000_000), { model: "opus-proxy" }),
            ],
            tokens: tokens(0, 0, 0, 1_000_000),
            usd: 20,
          },
          {
            thread: "override",
            updates: [
              request("override", "t", "msg_4", tokens(0, 1_000_000, 0, 0), {
                model: "fireworks/deepseek",
              }),
            ],
            tokens: tokens(0, 1_000_000, 0, 0),
            usd: 0.048,
          },
          {
            thread: "driver-rate-name",
            updates: [
              request("driver-rate-name", "t", "step:1", tokens(1_000_000, 0, 0, 0), {
                driver: ProviderDriverKind.make("antigravity"),
                model: "gemini-4-neon-xhigh",
              }),
            ],
            tokens: tokens(1_000_000, 0, 0, 0),
            usd: 3,
          },
          {
            thread: "unpriced",
            updates: [
              request("unpriced", "t", "msg_5", tokens(1_000_000, 0, 0, 0), {
                model: "mystery-model",
              }),
            ],
            tokens: tokens(1_000_000, 0, 0, 0),
            usd: 0,
          },
        ];
        for (const row of rows) {
          for (const update of row.updates) yield* recorder.requestUpdated(update);
        }
        for (const row of rows) {
          const spend = yield* spendOf(row.thread);
          assert.deepStrictEqual(spend?.tokens, row.tokens, row.thread);
          assert.closeTo(spend?.usd ?? -1, row.usd, 1e-9, row.thread);
        }
      }),
    ),
  );

  it.effect("counts a settled turn's totals only when none of its requests came live, once", () =>
    withSpend(
      Effect.gen(function* () {
        const recorder = yield* ThreadSpendRecorder.ThreadSpendRecorder;
        const own = tokens(10, 1_000, 100, 50);
        const span = { startedMinutesAgo: 5, completedMinutesAgo: 0 };
        const settle = (thread: string, turn: OrchestrationV2ProviderTurn) =>
          recorder.turnCompleted({
            driver: CLAUDE,
            threadId: ThreadId.make(thread),
            providerTurn: turn,
          });

        // Counted live: the adapter reports the work behind `otherUsage` as requests too.
        yield* recorder.requestUpdated(request("live", "t1", "msg_1", own));
        yield* settle(
          "live",
          providerTurn("t1", turnUsage(own, { inputTokens: 5_000, outputTokens: 500 }), span),
        );
        // No live requests: the whole turn counts, `otherUsage` split like the turn's own input.
        const fallback = providerTurn(
          "t3",
          turnUsage(own, { inputTokens: 1_110, outputTokens: 20 }),
          span,
          {
            model: "claude-opus-5-5",
            tokenUsage: {
              usedTokens: 1_110,
              inputTokens: 1_110,
              promptCacheTtlMs: 3_600_000,
              updatedAt: "",
            },
          },
        );
        yield* settle("fallback", fallback);
        yield* settle("fallback", fallback);

        assert.deepStrictEqual((yield* spendOf("live"))?.tokens, own);
        const fallbackSpend = yield* spendOf("fallback");
        assert.deepStrictEqual(fallbackSpend?.tokens, tokens(20, 2_000, 200, 70));
        // The turn's own writes use its 1-hour cache; subagent writes the 5-minute one.
        assert.closeTo(
          fallbackSpend?.usd ?? -1,
          20 * 4e-6 + 2_000 * 2e-7 + 100 * 8e-6 + 100 * 5e-6 + 70 * 2e-5,
          1e-12,
        );
      }),
    ),
  );

  it.effect("never counts negative uncached input when subagent shares round up", () =>
    withSpend(
      Effect.gen(function* () {
        const recorder = yield* ThreadSpendRecorder.ThreadSpendRecorder;
        // Half reads, half writes, and three subagent tokens: both shares round 1.5 up to 2.
        yield* recorder.turnCompleted({
          driver: CLAUDE,
          threadId: ThreadId.make("rounding"),
          providerTurn: providerTurn(
            "t-round",
            turnUsage(tokens(0, 1, 1, 0), { inputTokens: 3, outputTokens: 7 }),
            { startedMinutesAgo: 5, completedMinutesAgo: 0 },
          ),
        });
        assert.deepStrictEqual((yield* spendOf("rounding"))?.tokens, tokens(0, 3, 2, 7));
      }),
    ),
  );

  it.effect("prices spend recorded before the rate table loaded once it has", () => {
    let loaded = false;
    return withSpend(
      Effect.gen(function* () {
        const recorder = yield* ThreadSpendRecorder.ThreadSpendRecorder;
        yield* recorder.requestUpdated(
          request("early", "t-early", "msg_early", tokens(0, 0, 0, 1_000)),
        );
        assert.strictEqual((yield* spendOf("early"))?.usd, 0);
        loaded = true;
        assert.closeTo((yield* spendOf("early"))?.usd ?? -1, 1_000 * 2e-5, 1e-12);
      }),
      { listPricer: Effect.sync(() => (loaded ? pricer : () => 0)) },
    );
  });

  it.effect("keeps an hour of spend and never recounts a long live turn", () =>
    withSpend(
      Effect.gen(function* () {
        const recorder = yield* ThreadSpendRecorder.ThreadSpendRecorder;
        yield* recorder.requestUpdated(request("long", "t4", "msg_1", tokens(0, 0, 0, 1_000)));
        assert.deepStrictEqual((yield* spendOf("long"))?.tokens, tokens(0, 0, 0, 1_000));

        yield* TestClock.adjust("61 minutes");
        assert.isUndefined(yield* spendOf("long"));
        const settledNow = (id: string, output: number, startedMinutesAgo: number) => ({
          ...providerTurn(id, turnUsage(tokens(0, 0, 0, output)), {
            startedMinutesAgo: 0,
            completedMinutesAgo: 0,
          }),
          startedAt: DateTime.makeUnsafe(NOW_MS + 61 * MINUTE_MS - startedMinutesAgo * MINUTE_MS),
          completedAt: DateTime.makeUnsafe(NOW_MS + 61 * MINUTE_MS),
        });
        // Its requests aged out, but they were counted; settling adds nothing.
        yield* recorder.turnCompleted({
          driver: CLAUDE,
          threadId: ThreadId.make("long"),
          providerTurn: settledNow("t4", 1_000, 61),
        });
        assert.isUndefined(yield* spendOf("long"));
        // A three-hour turn reported only at its end counts its last hour.
        yield* recorder.turnCompleted({
          driver: CLAUDE,
          threadId: ThreadId.make("slow"),
          providerTurn: settledNow("t5", 3_000, 180),
        });
        assert.deepStrictEqual((yield* spendOf("slow"))?.tokens, tokens(0, 0, 0, 1_000));
      }),
    ),
  );

  it.effect("seeds turns that settled in the hour before startup", () => {
    const asked: Array<readonly [number, number]> = [];
    return withSpend(
      Effect.gen(function* () {
        assert.deepStrictEqual((yield* spendOf("recent"))?.tokens, tokens(20, 2_000, 200, 70));
        assert.deepStrictEqual((yield* spendOf("long"))?.tokens, tokens(0, 0, 0, 1_000));
        assert.deepStrictEqual(asked, [[NOW_MS - 60 * MINUTE_MS, NOW_MS]]);

        yield* TestClock.adjust("31 minutes");
        assert.isDefined(yield* spendOf("recent"));
        assert.isUndefined(yield* spendOf("long"));
      }),
      {
        asked,
        turns: [
          {
            threadId: ThreadId.make("recent"),
            providerTurn: providerTurn(
              "t6",
              turnUsage(tokens(10, 1_000, 100, 50), { inputTokens: 1_110, outputTokens: 20 }),
              { startedMinutesAgo: 20, completedMinutesAgo: 10 },
            ),
            runModel: "claude-opus-5-5",
          },
          {
            // Two thirds of it ran before the window.
            threadId: ThreadId.make("long"),
            providerTurn: providerTurn("t7", turnUsage(tokens(0, 0, 0, 3_000)), {
              startedMinutesAgo: 120,
              completedMinutesAgo: 30,
            }),
            runModel: null,
          },
        ],
      },
    );
  });
});
