import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { mSource, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  collectLimitNotices as collectLimitNoticesWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  type AntigravitySignInGroup,
  type LimitPool,
  type LimitPresentations,
  limitsNotice as limitsNoticeWith,
  type ResetCreditChoice,
  resetCountdown,
} from "./usageLimits.ts";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  claudeWeeklyWindowId,
  currentClaudeWindow,
  hasKeptHubWindows,
  type LimitAccount,
  remainingPercent,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string | Msg; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg({ context: "usage limit covering the whole plan" })`Overall`,
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(id: string, pool: LimitPool, resolve: M = mSource) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

/** @public */
export function collectExternalUsageLinks(presentations: LimitPresentations, resolve: M = mSource) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg`${{ provider }} on ${{ environment }}`),
  );
}

const limitNoticeCopy = (resolve: M) => ({
  needsUsageAccess: () => resolve(msg("Allow usage access to show this agent's limits.")),
  unsupported: () => resolve(msg("This account has no subscription limits.")),
  probeFailed: () => resolve(msg("Could not read limits.")),
  noLimitsReported: () => resolve(msg("No limits reported.")),
  unreadProviders: (source: string, providers: string) =>
    resolve(msg`${{ source }}: No Codex, Claude, or Grok accounts. Skipped ${{ providers }}.`),
  noAccountsReported: (source: string) => resolve(msg`${{ source }}: No accounts reported.`),
});

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: M = mSource,
): string | null {
  return limitsNoticeWith(limits, limitNoticeCopy(resolve));
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: M = mSource,
): readonly string[] {
  return collectLimitNoticesWith(presentations, limitNoticeCopy(resolve));
}

export function groupedLimitNotices(presentations: LimitPresentations, resolve: M = mSource) {
  const signIns = new Map<EnvironmentId, AntigravitySignInGroup>();
  const notices = collectLimitNoticesWith(presentations, limitNoticeCopy(resolve), signIns);
  return { notices, signIns };
}

/** @public */
export function formatDuration(ms: number, resolve: M = mSource): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg`${{ days }}d ${{ hours }}h`);
  if (hours > 0) return resolve(msg`${{ hours }}h ${{ minutes }}m`);
  // Time still left under a minute counts as a minute, so a countdown never reads "0m" early.
  return resolve(msg`${{ minutes: remaining > 0 ? Math.max(1, minutes) : 0 }}m`);
}

/** @public */
export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: M = mSource,
): ReadonlyArray<ResetCreditChoice> {
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        summary: expires
          ? resolve(
              msg`${{ label: values.label }} · ${{ count: values.count }} left · expires in ${{ expires }}`,
            )
          : resolve(msg`${{ label: values.label }} · ${{ count: values.count }} left`),
        actionLabel: resolve(msg({ context: "button that redeems a reset credit" })`Use`),
        confirmDescription: resolve(
          msg`${{ label: option.label }}: ${{ description: option.description }} This cannot be undone.`,
        ),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg`${{ count }} banked · expires in ${{ expires }}`)
              : resolve(msg`${{ count }} banked`)
            : expires
              ? resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked · next expires in ${{ expires }}`,
                      other: part`${{ count }} reset credits banked · next expires in ${{ expires }}`,
                    },
                  )}`,
                )
              : resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked`,
                      other: part`${{ count }} reset credits banked`,
                    },
                  )}`,
                ),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
    },
  ];
}

/**
 * `full` reads "resets in 2h 5m", `in` reads "in 2h 5m", `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: M = mSource,
  style: "full" | "in" | "refill" = "full",
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(msg({ context: "time until a usage window resets" })`in ${{ duration }}`);
  }
  if (style === "refill") return resolve(msg`↻ ${{ duration }}`);
  return resolve(msg`resets in ${{ duration }}`);
}

/**
 * Why a hub account's bars may be out of date, or null when its last read succeeded.
 * @public
 */
export function staleLimitsNotice(
  limits: ServerProviderUsageLimits,
  now: number,
  resolve: M = mSource,
): string | null {
  if (!hasKeptHubWindows(limits)) return null;
  const age = now - Date.parse(limits.checkedAt);
  const reason = limits.unavailable?.message ?? resolve(msg("Could not refresh limits."));
  if (age < MINUTE) {
    return resolve(
      msg`${{ reason }} Showing the reading from under a minute ago; it may be out of date.`,
    );
  }
  const duration = formatDuration(age, resolve);
  return resolve(
    msg`${{ reason }} Showing the reading from ${{ duration }} ago; it may be out of date.`,
  );
}

/** @public */
export function collectStaleLimitNotices(
  accounts: readonly LimitAccount[],
  now: number,
  resolve: M = mSource,
): readonly string[] {
  return accounts.flatMap((account) => {
    const notice = staleLimitsNotice(account.limits, now, resolve);
    const source =
      account.sourceLabel ?? PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
    return notice ? [`${source}: ${notice}`] : [];
  });
}

function describeClaudeWindow(window: ServerProviderUsageWindow, now: number, resolve: M): string {
  const percent = remainingPercent(window);
  const resets = formatResetsIn(window, now, resolve);
  return resets
    ? resolve(msg`${{ percent }}% left, ${{ resets }}`)
    : resolve(msg`${{ percent }}% left`);
}

export interface ClaudeUsageSummary {
  readonly label: string;
  readonly detail: string | null;
}

/**
 * The picker's usage line for a Claude account: the weekly window governing `model`, else the
 * five-hour one, with the account-wide weekly (after a per-model window) and five-hour as detail.
 * Null for other drivers and accounts reporting neither window (API keys, a failed probe).
 * @public
 */
export function claudeUsageSummary(
  provider: ServerProvider,
  model: string,
  now: number,
  resolve: M = mSource,
): ClaudeUsageSummary | null {
  const session = currentClaudeWindow(provider, "five_hour", now);
  const weeklyId = claudeWeeklyWindowId(provider, model);
  const weekly = weeklyId ? currentClaudeWindow(provider, weeklyId, now) : undefined;
  const primary = weekly ?? session;
  if (!primary) return null;
  const details: string[] = [];
  if (weekly && weeklyId !== "seven_day") {
    const accountWeekly = currentClaudeWindow(provider, "seven_day", now);
    if (accountWeekly) {
      const line = describeClaudeWindow(accountWeekly, now, resolve);
      details.push(resolve(msg`Weekly: ${{ line }}`));
    }
  }
  if (weekly && session) {
    const line = describeClaudeWindow(session, now, resolve);
    details.push(resolve(msg`Session: ${{ line }}`));
  }
  return {
    label: describeClaudeWindow(primary, now, resolve),
    detail: details.length > 0 ? details.join(" · ") : null,
  };
}
