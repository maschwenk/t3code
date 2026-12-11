import type { ThreadId, ThreadLoadTokens } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** One thread's own model spend over a trailing window, not rolled up into its parent. */
export interface ThreadSpendWindow {
  /** What these tokens would cost at API prices. */
  readonly usd: number;
  readonly tokens: ThreadLoadTokens;
}

export class ThreadSpend extends Context.Service<
  ThreadSpend,
  {
    /** Each thread's spend over the trailing hour, counted per model request as it happens. */
    readonly lastHour: Effect.Effect<ReadonlyMap<ThreadId, ThreadSpendWindow>>;
  }
>()("t3/resourceTelemetry/ThreadSpend") {}

/** Reports no spend. Replaced by the live layer. */
export const layerEmpty = Layer.succeed(ThreadSpend, {
  lastHour: Effect.succeed(new Map()),
});
