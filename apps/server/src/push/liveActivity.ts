/**
 * The Live Activity card for direct push builds. This environment plays the relay's part for
 * its own threads: the aggregate, update policy and payload shape follow
 * infra/relay/src/agentActivity (agentActivityAggregate.ts, ApnsDeliveries.ts, ApnsClient.ts),
 * so the app's AgentActivity layout renders either source the same way.
 */
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

type Phase = RelayAgentActivityState["phase"];

const LIVE_ACTIVITY_NAME = "AgentActivity";
// A finished row stays on the card this long, then the card ends.
export const TERMINAL_DISPLAY_TTL_MS = 15 * 60 * 1_000;
// An environment that dies mid-run never publishes the end; expire its rows instead.
const RUNNING_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_ROW_TTL_MS = 24 * 60 * 60 * 1_000;
// iOS budgets Live Activity pushes; text-only changes wait this long between sends.
export const MIN_UPDATE_INTERVAL_MS = 15_000;
// A card nobody updates turns stale; healthy runs can go quiet for minutes between events.
export const STALE_AFTER_SECONDS = 10 * 60;
const DISMISS_AFTER_SECONDS = 5 * 60;
const CONTENTLESS_DISMISS_AFTER_SECONDS = 15;
const MAX_PAYLOAD_BYTES = 4096;
const MAX_TEXT_LENGTH = 120;
const MAX_STATUS_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;
const MIN_FITTED_TEXT_LENGTH = 8;
// The lock screen banner renders five rows.
const MAX_ROWS = 5;

function epochMs(iso: string): number {
  return Option.match(DateTime.make(iso), {
    onNone: () => Number.NaN,
    onSome: (dateTime) => dateTime.epochMilliseconds,
  });
}

function isTerminal(phase: Phase): boolean {
  return phase === "completed" || phase === "failed";
}

function isAttention(phase: Phase): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function isExpired(state: RelayAgentActivityState, nowMs: number): boolean {
  const ttl =
    state.phase === "running" || state.phase === "starting"
      ? RUNNING_ROW_TTL_MS
      : WAITING_ROW_TTL_MS;
  const updatedAtMs = epochMs(state.updatedAt);
  return Number.isNaN(updatedAtMs) || nowMs > updatedAtMs + ttl;
}

function isRecentTerminal(state: RelayAgentActivityState, nowMs: number): boolean {
  const updatedAtMs = epochMs(state.updatedAt);
  return (
    isTerminal(state.phase) &&
    !Number.isNaN(updatedAtMs) &&
    nowMs - updatedAtMs <= TERMINAL_DISPLAY_TTL_MS
  );
}

/** Whether a state can still appear on the card; others can be forgotten. */
export function isDisplayable(state: RelayAgentActivityState, nowMs: number): boolean {
  return isTerminal(state.phase) ? isRecentTerminal(state, nowMs) : !isExpired(state, nowMs);
}

export function statusForPhase(phase: Phase): string {
  switch (phase) {
    case "waiting_for_approval":
      return "Approval";
    case "waiting_for_input":
      return "Input";
    case "completed":
      return "Done";
    case "failed":
      return "Failed";
    case "starting":
      return "Connecting";
    case "running":
      return "Working";
    case "stale":
      return "Waiting";
  }
}

function phasePriority(phase: Phase): number {
  if (isAttention(phase)) return 0;
  if (phase === "failed") return 1;
  if (phase === "starting" || phase === "running") return 2;
  return 3;
}

function truncate(value: string, maxLength: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxLength ? trimmed : `${trimmed.slice(0, maxLength - 3).trimEnd()}...`;
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  return !trimmed.startsWith("/") || trimmed.startsWith("//")
    ? "/"
    : truncate(trimmed, MAX_DEEP_LINK_LENGTH);
}

function rowForState(state: RelayAgentActivityState): RelayAgentActivityAggregateRow {
  return {
    environmentId: state.environmentId,
    threadId: state.threadId,
    projectTitle: truncate(state.projectTitle, MAX_TEXT_LENGTH),
    threadTitle: truncate(state.threadTitle, MAX_TEXT_LENGTH),
    modelTitle: truncate(state.modelTitle, MAX_TEXT_LENGTH),
    phase: state.phase,
    status: truncate(statusForPhase(state.phase), MAX_STATUS_LENGTH),
    updatedAt: state.updatedAt,
    deepLink: sanitizeDeepLink(state.deepLink),
  };
}

const newestFirst = (a: RelayAgentActivityState, b: RelayAgentActivityState) =>
  b.updatedAt.localeCompare(a.updatedAt);

/**
 * What the card shows for this environment's threads: unfinished work first, then work that
 * finished in the last 15 minutes. Null when there is nothing to show, which ends the card.
 */
export function makeAggregateState(input: {
  readonly states: ReadonlyArray<RelayAgentActivityState>;
  readonly nowMs: number;
}): RelayAgentActivityAggregateState | null {
  const active = input.states
    .filter((state) => !isTerminal(state.phase) && !isExpired(state, input.nowMs))
    .toSorted((a, b) => phasePriority(a.phase) - phasePriority(b.phase) || newestFirst(a, b));
  const recentTerminal = input.states
    .filter((state) => isRecentTerminal(state, input.nowMs))
    .toSorted(newestFirst);
  const shown = [...active, ...recentTerminal].slice(0, MAX_ROWS);
  const newest = [...active, ...recentTerminal].toSorted(newestFirst)[0];
  if (newest === undefined) return null;
  return {
    title: "T3 Code",
    subtitle:
      active.length > 0
        ? "Agent work in progress"
        : newest.phase === "failed"
          ? "Agent work failed"
          : "Agent work completed",
    activeCount: active.length,
    updatedAt: newest.updatedAt,
    activities: shown.map(rowForState),
  };
}

function rowKey(row: RelayAgentActivityAggregateRow): string {
  return `${row.environmentId}\u0000${row.threadId}`;
}

/**
 * Whether a phase moved, or a thread joined or left the card. These go out at high priority and
 * skip the throttle: each may be the last change before the next one, minutes later.
 */
export function isTransition(
  previous: RelayAgentActivityAggregateState,
  next: RelayAgentActivityAggregateState,
): boolean {
  if (previous.activeCount !== next.activeCount) return true;
  if (previous.activities.length !== next.activities.length) return true;
  const previousPhases = new Map(previous.activities.map((row) => [rowKey(row), row.phase]));
  return next.activities.some((row) => previousPhases.get(rowKey(row)) !== row.phase);
}

export function shouldUpdate(input: {
  readonly previous: RelayAgentActivityAggregateState | null;
  readonly next: RelayAgentActivityAggregateState;
  readonly lastSentAtMs: number | null;
  readonly nowMs: number;
}): boolean {
  if (input.previous === null || input.lastSentAtMs === null) return true;
  if (JSON.stringify(input.previous) === JSON.stringify(input.next)) return false;
  if (isTransition(input.previous, input.next)) return true;
  return input.nowMs - input.lastSentAtMs >= MIN_UPDATE_INTERVAL_MS;
}

export interface LiveActivityPush {
  readonly priority: "5" | "10";
  readonly payload: unknown;
}

function buildPayload(input: {
  readonly event: "update" | "end";
  readonly state: RelayAgentActivityAggregateState | null;
  readonly highPriority: boolean;
  readonly nowSeconds: number;
}): LiveActivityPush {
  const timestamp = input.nowSeconds;
  const contentState =
    input.state === null
      ? {}
      : { "content-state": { name: LIVE_ACTIVITY_NAME, props: JSON.stringify(input.state) } };
  if (input.event === "end") {
    return {
      priority: "10",
      payload: {
        aps: {
          timestamp,
          event: "end",
          ...contentState,
          "dismissal-date":
            timestamp + (input.state ? DISMISS_AFTER_SECONDS : CONTENTLESS_DISMISS_AFTER_SECONDS),
        },
      },
    };
  }
  return {
    priority: input.highPriority ? "10" : "5",
    payload: {
      aps: {
        timestamp,
        event: "update",
        ...contentState,
        "stale-date": timestamp + STALE_AFTER_SECONDS,
      },
    },
  };
}

function payloadBytes(push: LiveActivityPush): number {
  return new TextEncoder().encode(JSON.stringify(push.payload)).byteLength;
}

/**
 * The APNs payload for an update or end. Text limits count characters, so multibyte titles can
 * still pass APNs' 4 KB limit; shorten titles, then drop the lowest rows, until it fits.
 * Alerts never ride on these: banners go out separately, so the card never rings twice.
 */
export function makeLiveActivityPush(input: {
  readonly event: "update" | "end";
  readonly state: RelayAgentActivityAggregateState | null;
  readonly highPriority: boolean;
  readonly nowSeconds: number;
}): LiveActivityPush {
  let push = buildPayload(input);
  const state = input.state;
  if (state === null) return push;
  let rowCount = state.activities.length;
  let maxTextLength = MAX_TEXT_LENGTH;
  while (
    payloadBytes(push) > MAX_PAYLOAD_BYTES &&
    (rowCount > 0 || maxTextLength > MIN_FITTED_TEXT_LENGTH)
  ) {
    if (maxTextLength > MIN_FITTED_TEXT_LENGTH) {
      maxTextLength = Math.floor(maxTextLength * 0.8);
    } else {
      rowCount -= 1;
      maxTextLength = MAX_TEXT_LENGTH;
    }
    push = buildPayload({
      ...input,
      state: {
        ...state,
        activities: state.activities.slice(0, rowCount).map((row) => ({
          ...row,
          projectTitle: truncate(row.projectTitle, maxTextLength),
          threadTitle: truncate(row.threadTitle, maxTextLength),
          modelTitle: truncate(row.modelTitle, maxTextLength),
        })),
      },
    });
  }
  return push;
}
