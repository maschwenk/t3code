import type { CeoPlanBurn } from "@t3tools/contracts/ceoMode";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

export const TOKEN_WINDOW_MINUTES = 15;
/** An answer within this long of the one before keeps the streak going. */
const STREAK_GAP_MS = 60_000;
const MINUTE_MS = 60_000;
/** Pace is projected only once this percent of the limit window has passed. */
const MIN_ELAPSED_PERCENT_TO_PROJECT = 5;

const ENDED_TURN_STATUSES: ReadonlySet<OrchestrationV2ProviderTurn["status"]> = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

export interface TurnTokenSample {
  readonly startedAtMs: number | null;
  readonly completedAtMs: number;
  /** Input, cache reads and writes included, plus output, plus the provider's other agents. */
  readonly tokens: number;
}

/**
 * A finished turn's token count, or null while it runs, when its provider reported none, or when
 * the turn only ran a local command, whose counters are not model work.
 */
export function turnTokenSample(turn: OrchestrationV2ProviderTurn): TurnTokenSample | null {
  const usage = turn.turnTokenUsage;
  if (
    !ENDED_TURN_STATUSES.has(turn.status) ||
    usage === undefined ||
    usage.localCommand === true ||
    turn.completedAt === null
  ) {
    return null;
  }
  const tokens =
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.otherUsage?.inputTokens ?? 0) +
    (usage.otherUsage?.outputTokens ?? 0);
  if (tokens === 0) return null;
  return {
    startedAtMs: turn.startedAt === null ? null : DateTime.toEpochMillis(turn.startedAt),
    completedAtMs: DateTime.toEpochMillis(turn.completedAt),
    tokens,
  };
}

/**
 * Tokens per minute over the `windowMinutes` before `nowMs`. A turn reports its tokens when it
 * ends, so each turn's count is spread evenly over the time it ran and only its share inside the
 * window counts; a turn still running counts once it ends.
 */
export function tokensPerMinute(
  samples: Iterable<TurnTokenSample>,
  nowMs: number,
  windowMinutes: number = TOKEN_WINDOW_MINUTES,
): number {
  const windowStart = nowMs - windowMinutes * MINUTE_MS;
  let total = 0;
  for (const sample of samples) {
    const end = sample.completedAtMs;
    const start = Math.min(sample.startedAtMs ?? end, end);
    if (end <= start) {
      if (end > windowStart && end <= nowMs) total += sample.tokens;
      continue;
    }
    const overlap = Math.max(0, Math.min(end, nowMs) - Math.max(start, windowStart));
    total += (sample.tokens * overlap) / (end - start);
  }
  return Math.round(total / windowMinutes);
}

/**
 * Burn pace of every plan window the providers and limit sources report, pooled per driver the
 * way the usage page pools accounts.
 */
export function planBurns(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly limitSources: ReadonlyArray<UsageLimitSourceSnapshot>;
  readonly nowMs: number;
}): ReadonlyArray<CeoPlanBurn> {
  // Pools are keyed by environment. This server is the only one, so any id works.
  const presentations = new Map([
    [
      EnvironmentId.make("local"),
      {
        entry: { target: { label: "This machine" } },
        serverConfig: { providers: input.providers, usageLimitSources: input.limitSources },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), input.nowMs);
  return pools.flatMap((pool) =>
    pool.windows.map((window) => {
      const elapsedPercent =
        window.paceRemainingPercent === null ? null : 100 - window.paceRemainingPercent;
      const resetAt = window.resets[0]?.at;
      return {
        id: `${pool.driver}:${window.id}`,
        driver: pool.driver,
        label: window.label,
        windowKind: window.kind,
        accounts: Math.max(1, window.members.length),
        usedPercent: window.usedPercent,
        elapsedPercent,
        projectedPercent:
          elapsedPercent === null || elapsedPercent < MIN_ELAPSED_PERCENT_TO_PROJECT
            ? null
            : Math.round((window.usedPercent / elapsedPercent) * 100),
        pace: window.pace,
        resetsAt: resetAt === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(resetAt)),
      };
    }),
  );
}

export interface Streak {
  readonly count: number;
  readonly lastAtMs: number | null;
}

export const NO_STREAK: Streak = { count: 0, lastAtMs: null };

/** The streak after an answer at `atMs`: one longer if the last answer was within a minute. */
export function extendStreak(previous: Streak, atMs: number): Streak {
  return previous.lastAtMs !== null && atMs - previous.lastAtMs <= STREAK_GAP_MS
    ? { count: previous.count + 1, lastAtMs: atMs }
    : { count: 1, lastAtMs: atMs };
}

/** The streak as shown now: zero once a minute passed without an answer. */
export function currentStreak(streak: Streak, nowMs: number): number {
  return streak.lastAtMs !== null && nowMs - streak.lastAtMs <= STREAK_GAP_MS ? streak.count : 0;
}
