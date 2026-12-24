import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  readDirectPushAgentActivity,
  registerDirectPushLiveActivity,
} from "@t3tools/client-runtime/direct-push";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import * as Exit from "effect/Exit";
import { getMessages, msg } from "gt-react-native";
import type { LiveActivity } from "expo-widgets";
import { AppState } from "react-native";

import { loadOrCreateAgentAwarenessDeviceId, loadPreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import type { AgentActivityProps } from "../../widgets/AgentActivity";
import { publishAgentActivityWidget } from "../../widgets/publishAgentActivityWidget";
import {
  dismissEndedAgentLiveActivities,
  getAgentLiveActivities,
  startAgentLiveActivity,
} from "./agentLiveActivity";
import { isDirectPushBuild } from "./capabilities";
import {
  directPushConnectionsAtom,
  getDirectPushComputers,
  runEnvironmentRequest,
  syncDirectPushRegistrations,
} from "./directPushRegistration";

/*
 * The Live Activity card for builds signed by your own Apple team. T3 Connect's relay can't push
 * to these, so one connected computer drives the card with your APNs key instead. Several would
 * overwrite each other's rows, so the card follows the computer you last sent work to.
 */

// Matches the computer's stale date, so a card it stops updating still expires.
const STALE_AFTER_MS = 10 * 60_000;
// Later refreshes re-send the token in case the computer dropped it; this spaces the repeats.
const HANDOVER_REFRESH_MS = 60_000;

let preferredEnvironmentId: EnvironmentId | null = null;
// Computers holding the card's current token, so a new owner's predecessor can be told to stop.
const cardHolders = new Map<EnvironmentId, { readonly token: string; readonly atMs: number }>();
const observedActivityIds = new Set<string>();

function warn(context: string, error: unknown): void {
  if (__DEV__) console.warn(`[direct-push] ${context}`, error);
}

function cardOwner(): readonly [EnvironmentId, PreparedConnection] | null {
  const connections = appAtomRegistry.get(directPushConnectionsAtom);
  const computers = getDirectPushComputers();
  const candidates = [...connections]
    .filter(([environmentId]) => {
      const status = computers.get(environmentId)?.status;
      return status === "sending" || status === "ready";
    })
    .sort(([a], [b]) => a.localeCompare(b));
  return (
    candidates.find(([environmentId]) => environmentId === preferredEnvironmentId) ??
    candidates[0] ??
    null
  );
}

function propsFor(aggregate: RelayAgentActivityAggregateState): AgentActivityProps {
  return {
    title: aggregate.title,
    subtitle: aggregate.subtitle,
    activeCount: aggregate.activeCount,
    updatedAt: aggregate.updatedAt,
    activities: aggregate.activities,
  };
}

function startCard(props: AgentActivityProps): LiveActivity<AgentActivityProps> | null {
  try {
    return startAgentLiveActivity(props, new Date(Date.now() + STALE_AFTER_MS));
  } catch (error) {
    warn("could not start the Live Activity", error);
    return null;
  }
}

function currentCard(): LiveActivity<AgentActivityProps> | null {
  try {
    dismissEndedAgentLiveActivities();
    const [card, ...extras] = getAgentLiveActivities();
    // One computer updates one card; extras from racing starts would freeze.
    for (const extra of extras) {
      extra
        .end("immediate")
        .catch((error: unknown) => warn("could not end a duplicate card", error));
    }
    return card ?? null;
  } catch (error) {
    warn("could not list Live Activities", error);
    return null;
  }
}

async function sendToken(
  prepared: PreparedConnection,
  activityPushToken: string | null,
): Promise<boolean> {
  const deviceId = await loadOrCreateAgentAwarenessDeviceId();
  const exit = await runEnvironmentRequest(
    registerDirectPushLiveActivity(prepared, { deviceId, activityPushToken }),
  );
  if (Exit.isFailure(exit)) {
    warn("Live Activity handover failed", exit.cause);
    return false;
  }
  return exit.value.registered;
}

async function handOver(token: string): Promise<void> {
  const owner = cardOwner();
  if (owner === null) return;
  const [ownerId, prepared] = owner;
  const connections = appAtomRegistry.get(directPushConnectionsAtom);
  for (const [environmentId] of cardHolders) {
    if (environmentId === ownerId) continue;
    cardHolders.delete(environmentId);
    const previous = connections.get(environmentId);
    if (previous) void sendToken(previous, null);
  }
  const held = cardHolders.get(ownerId);
  if (held?.token === token && Date.now() - held.atMs < HANDOVER_REFRESH_MS) return;
  let registered = await sendToken(prepared, token);
  if (!registered) {
    // The computer has no record of this phone yet, or dropped it.
    await syncDirectPushRegistrations({ force: true });
    registered = await sendToken(prepared, token);
  }
  if (registered) cardHolders.set(ownerId, { token, atMs: Date.now() });
}

// Token rotations must reach the computer, or it keeps pushing to a token Apple discarded.
function observeCard(card: LiveActivity<AgentActivityProps>): void {
  const id = card.getId();
  if (observedActivityIds.has(id)) return;
  observedActivityIds.add(id);
  card.addPushTokenListener((event) => {
    if (event.pushToken) void handOver(event.pushToken);
  });
}

async function handOverCard(card: LiveActivity<AgentActivityProps>): Promise<void> {
  observeCard(card);
  const token = await card.getPushToken().catch(() => null);
  if (token) await handOver(token);
}

async function refreshOnce(): Promise<void> {
  const owner = cardOwner();
  if (owner === null) return;
  const exit = await runEnvironmentRequest(readDirectPushAgentActivity(owner[1]));
  // An older T3 Code without Live Activity support, or the computer is unreachable.
  if (Exit.isFailure(exit)) return;
  const { aggregate } = exit.value;
  publishAgentActivityWidget({ kind: "snapshot", aggregate }).catch((error: unknown) =>
    warn("widget publish failed", error),
  );
  let card = currentCard();
  if (card === null && aggregate !== null && aggregate.activeCount > 0) {
    const preferences = await loadPreferences().catch(() => null);
    // The reads above yield; a send may have started the card meanwhile.
    card =
      preferences?.liveActivitiesEnabled === false
        ? null
        : (currentCard() ?? startCard(propsFor(aggregate)));
  }
  if (card !== null) await handOverCard(card);
}

let activeRefresh: Promise<void> | null = null;
let refreshRequested = false;

/** Repaints the widget from the card's computer and starts or hands over the card. Calls coalesce. */
export function refreshDirectPushLiveActivity(): Promise<void> {
  if (!isDirectPushBuild()) return Promise.resolve();
  if (activeRefresh !== null) {
    refreshRequested = true;
    return activeRefresh;
  }
  activeRefresh = (async () => {
    do {
      refreshRequested = false;
      // Registration first: a computer only takes a card from a phone it knows.
      await syncDirectPushRegistrations();
      await refreshOnce().catch((error: unknown) => warn("Live Activity refresh failed", error));
    } while (refreshRequested);
  })().finally(() => {
    activeRefresh = null;
  });
  return activeRefresh;
}

/** Shows a card as soon as work is sent, before the computer has published its first state. */
export function armDirectPushLiveActivity(input: {
  readonly environmentId: EnvironmentId;
  readonly threadTitle: string;
  readonly projectTitle: string;
}): void {
  if (!isDirectPushBuild()) return;
  preferredEnvironmentId = input.environmentId;
  void (async () => {
    const [preferences, m] = await Promise.all([
      loadPreferences().catch(() => null),
      getMessages(),
    ]);
    if (preferences?.liveActivitiesEnabled !== false && currentCard() === null) {
      const nowIso = new Date().toISOString();
      startCard({
        title: "T3 Code",
        subtitle: m(msg("Agent work in progress")),
        activeCount: 1,
        updatedAt: nowIso,
        activities: [
          {
            environmentId: input.environmentId,
            threadId: "",
            projectTitle: input.projectTitle,
            threadTitle: input.threadTitle,
            modelTitle: "",
            phase: "starting",
            status: m(msg({ context: "agent status" })`Connecting`),
            updatedAt: nowIso,
            deepLink: "/",
          },
        ],
      });
    }
    await refreshDirectPushLiveActivity();
  })();
}

/** App-lifetime Live Activity upkeep for direct push builds; a no-op in builds T3's relay reaches. */
export function installDirectPushLiveActivity(): () => void {
  if (!isDirectPushBuild()) return () => {};
  const unsubscribe = appAtomRegistry.subscribe(
    directPushConnectionsAtom,
    () => void refreshDirectPushLiveActivity(),
    { immediate: true },
  );
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active") void refreshDirectPushLiveActivity();
  });
  return () => {
    unsubscribe();
    appStateSubscription.remove();
  };
}
