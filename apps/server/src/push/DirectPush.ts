import type {
  DirectPushLiveActivityRegistrationRequest,
  DirectPushLiveActivityRegistrationResult,
  DirectPushQuickReplies,
  DirectPushRegistrationResult,
} from "@t3tools/contracts/directPush";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  RelayAgentAwarenessPreferences,
  RelayApnsEnvironment,
  type RelayAgentActivityAggregateState,
  type RelayAgentActivityState,
  type RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Apns from "./apns.ts";
import * as LiveActivity from "./liveActivity.ts";

const DIRECT_PUSH_DEVICES_SECRET = "direct-push-devices";
export const DIRECT_PUSH_APNS_CREDENTIALS_SECRET = "direct-push-apns-credentials";

const MAX_DEVICES = 20;
const MAX_ALERT_TEXT_LENGTH = 120;
// A lock screen banner shows about four lines of body text.
const MAX_SUMMARY_LENGTH = 180;
// A sentence shorter than this ("Done.") says little; the summary takes the next one too.
const MIN_SUMMARY_LENGTH = 40;
// Matches the relay: a completion older than this is a replay, not news.
const TERMINAL_ALERT_FRESHNESS_MS = 2 * 60 * 1_000;
// Apple's answers for a token that will never work again.
const PERMANENT_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "Unregistered",
]);
// A card the phone just started may be waiting on its thread's first publish; don't end it yet.
const FRESHLY_ARMED_GRACE_MS = 2 * 60 * 1_000;
// Re-sends an unchanged card this often while work runs, so it never reaches its stale date.
const QUIET_CARD_REFRESH_MS = 5 * 60 * 1_000;
const LIVE_ACTIVITY_SWEEP_INTERVAL = "1 minute";

const AppleId = Schema.String.check(
  Schema.makeFilter((value) => /^[A-Z0-9]{10}$/.test(value), {
    expected: "a 10-character Apple identifier",
  }),
);

export const StoredApnsCredentials = Schema.Struct({
  teamId: AppleId,
  keyId: AppleId,
  privateKey: Schema.String,
});
export type StoredApnsCredentials = typeof StoredApnsCredentials.Type;

const StoredDevice = Schema.Struct({
  deviceId: Schema.String,
  label: Schema.String,
  bundleId: Schema.String,
  apsEnvironment: RelayApnsEnvironment,
  pushToken: Schema.String,
  preferences: RelayAgentAwarenessPreferences,
  registeredAt: Schema.String,
  // The phone's Live Activity card, while this environment drives it.
  activityPushToken: Schema.optional(Schema.String),
  activityRegisteredAt: Schema.optional(Schema.String),
});
export type StoredDevice = typeof StoredDevice.Type;

const StoredDevices = Schema.Struct({ devices: Schema.Array(StoredDevice) });

interface LiveActivitySend {
  readonly device: StoredDevice;
  readonly token: string;
  readonly event: "update" | "end";
  readonly state: RelayAgentActivityAggregateState | null;
  readonly highPriority: boolean;
}

const decodeStoredDevices = Schema.decodeUnknownOption(Schema.fromJsonString(StoredDevices));
const encodeStoredDevices = Schema.encodeSync(Schema.fromJsonString(StoredDevices));
const decodeStoredCredentials = Schema.decodeUnknownOption(
  Schema.fromJsonString(StoredApnsCredentials),
);
export const encodeStoredApnsCredentials = Schema.encodeSync(
  Schema.fromJsonString(StoredApnsCredentials),
);

export const readDirectPushDevices = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets.get(DIRECT_PUSH_DEVICES_SECRET).pipe(
    Effect.map((bytes) =>
      Option.isNone(bytes)
        ? []
        : Option.match(decodeStoredDevices(new TextDecoder().decode(bytes.value)), {
            onNone: () => [],
            onSome: (stored) => stored.devices,
          }),
    ),
  );

export const readApnsCredentials = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets
    .get(DIRECT_PUSH_APNS_CREDENTIALS_SECRET)
    .pipe(
      Effect.map((bytes) =>
        Option.isNone(bytes)
          ? null
          : Option.getOrNull(decodeStoredCredentials(new TextDecoder().decode(bytes.value))),
      ),
    );

type Phase = RelayAgentActivityState["phase"];

function isTerminal(phase: Phase): boolean {
  return phase === "completed" || phase === "failed";
}

function isAttention(phase: Phase): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

/**
 * Whether a published state is news worth an alert. `previous` is the phase this process last
 * published for the thread, or undefined when it has published none since the thread went quiet.
 */
export function shouldAlertForState(input: {
  readonly previous: Phase | undefined;
  readonly state: RelayAgentActivityState;
  readonly startedAtMs: number;
  readonly nowMs: number;
}): boolean {
  const { phase } = input.state;
  if (!isTerminal(phase) && !isAttention(phase)) return false;
  if (input.previous === phase) return false;
  const updatedAtMs = Option.match(DateTime.make(input.state.updatedAt), {
    onNone: () => Number.NaN,
    onSome: (dateTime) => dateTime.epochMilliseconds,
  });
  if (Number.isNaN(updatedAtMs)) return false;
  if (isTerminal(phase)) return input.nowMs - updatedAtMs <= TERMINAL_ALERT_FRESHNESS_MS;
  // With no baseline, only a request raised after startup is new; older ones replay on restart.
  return input.previous !== undefined || updatedAtMs > input.startedAtMs;
}

function deviceWantsAlert(device: StoredDevice, phase: Phase): boolean {
  const preferences = device.preferences;
  if (!preferences.notificationsEnabled) return false;
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
    default:
      return false;
  }
}

function truncate(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= MAX_ALERT_TEXT_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_ALERT_TEXT_LENGTH - 3).trimEnd()}...`;
}

const STATUS_BY_PHASE: Partial<Record<Phase, string>> = {
  waiting_for_approval: "Approval",
  waiting_for_input: "Input",
  completed: "Done",
  failed: "Failed",
};

function isDecorationLine(line: string): boolean {
  return (
    /^#{1,6}\s/.test(line) ||
    line.startsWith("|") ||
    line.startsWith("<!--") ||
    /^([-*_])\1{2,}$/.test(line) ||
    // A line that is only a bold label, such as "**What changed**".
    /^(\*\*|__)[^*_]+(\*\*|__):?$/.test(line)
  );
}

/**
 * The opening of an agent's reply as plain text: its first sentence, or two when the first is
 * very short. Markdown, code blocks, headings and tables are dropped. Undefined when nothing is left.
 */
export function replySummary(reply: string): string | undefined {
  const lines = reply
    .replace(/```[\s\S]*?(```|$)/g, "\n\n")
    .split("\n")
    .map((line) => line.trim());
  const paragraph: Array<string> = [];
  for (const line of lines) {
    if (line === "") {
      if (paragraph.length > 0) break;
      continue;
    }
    if (isDecorationLine(line)) {
      if (paragraph.length > 0) break;
      continue;
    }
    paragraph.push(line.replace(/^([-*+]|\d+[.)])\s+/, "").replace(/^>\s*/, ""));
  }
  const plain = paragraph
    .join(" ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`|~~/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain === "") return undefined;
  const sentences = plain.split(/(?<=[.!?])\s+(?=[A-Z0-9"'([])/);
  let summary = "";
  for (const sentence of sentences) {
    const next = summary === "" ? sentence : `${summary} ${sentence}`;
    if (summary !== "" && next.length > MAX_SUMMARY_LENGTH) break;
    summary = next;
    if (summary.length >= MIN_SUMMARY_LENGTH) break;
  }
  return summary.length <= MAX_SUMMARY_LENGTH
    ? summary
    : `${summary.slice(0, MAX_SUMMARY_LENGTH - 3).trimEnd()}...`;
}

/** What an alert says beyond the thread's title and phase. */
export interface AlertDetails {
  /** The finished run's last reply. */
  readonly lastReply?: string | undefined;
  /** The model's one-sentence summary of the finished run, preferred over the reply's opening. */
  readonly summary?: string | undefined;
  /** The question or approval a waiting thread shows. */
  readonly requestText?: string | undefined;
}

function alertBody(state: RelayAgentActivityState, details: AlertDetails): string | undefined {
  switch (state.phase) {
    case "completed":
      return (
        details.summary ??
        (details.lastReply === undefined ? undefined : replySummary(details.lastReply))
      );
    case "waiting_for_input":
    case "waiting_for_approval":
      return details.requestText;
    default:
      return undefined;
  }
}

function alertForState(
  state: RelayAgentActivityState,
  details: AlertDetails,
  quickReplies: DirectPushQuickReplies | undefined,
): Apns.ApnsAlert {
  return {
    title: truncate(state.threadTitle),
    body:
      alertBody(state, details) ??
      truncate(`${STATUS_BY_PHASE[state.phase] ?? state.headline}: ${state.projectTitle}`),
    environmentId: state.environmentId,
    threadId: state.threadId,
    deepLink: state.deepLink,
    quickReplies,
  };
}

export class DirectPush extends Context.Service<
  DirectPush,
  {
    readonly registerDevice: (
      request: RelayDeviceRegistrationRequest,
    ) => Effect.Effect<DirectPushRegistrationResult, ServerSecretStore.SecretStoreError>;
    readonly unregisterDevice: (
      deviceId: string,
    ) => Effect.Effect<void, ServerSecretStore.SecretStoreError>;
    readonly hasDevices: Effect.Effect<boolean>;
    /**
     * Alerts registered devices when a confirmed thread state is news, and repaints their Live
     * Activity cards. Never fails.
     */
    readonly publish: (input: {
      readonly threadId: ThreadId;
      readonly state: RelayAgentActivityState | null;
      /** The finished run's last reply; a completion alert opens with it. */
      readonly lastReply?: string | undefined;
      /**
       * The finished run's one-sentence summary, awaited like `quickReplies`; the alert opens with
       * it instead of the reply when it comes.
       */
      readonly summary?: Effect.Effect<string | undefined> | undefined;
      /** The question or approval a waiting thread shows. */
      readonly requestText?: string | undefined;
      /**
       * The alert's buttons, read only when the state alerts. A completion's wait on its pills
       * runs in the background, so this publish and the Live Activity cards don't wait with it.
       */
      readonly quickReplies?: Effect.Effect<DirectPushQuickReplies | undefined> | undefined;
    }) => Effect.Effect<void>;
    /** Waits for completion alerts that are still readying their buttons. */
    readonly awaitAlerts: Effect.Effect<void>;
    readonly registerLiveActivity: (
      request: DirectPushLiveActivityRegistrationRequest,
    ) => Effect.Effect<
      DirectPushLiveActivityRegistrationResult,
      ServerSecretStore.SecretStoreError
    >;
    /** What a newly started card should show: this environment's current threads. */
    readonly agentActivity: Effect.Effect<RelayAgentActivityAggregateState | null>;
    /** Ends idle cards, sends throttled changes, and keeps quiet cards from going stale. */
    readonly sweepLiveActivities: Effect.Effect<void>;
  }
>()("t3/push/DirectPush") {}

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const apns = yield* Apns.ApnsSender;
  const startedAtMs = (yield* DateTime.now).epochMilliseconds;
  const alertsReadyingButtons = yield* FiberSet.make<void>();
  const lastPhaseByThread = new Map<ThreadId, Phase>();
  // Every published state, the card's source; publishes stop when a thread goes quiet.
  const statesByThread = new Map<ThreadId, RelayAgentActivityState>();
  // What each card last received, keyed by its push token, so repeats are not re-sent.
  const sentByActivityToken = new Map<
    string,
    { readonly aggregate: RelayAgentActivityAggregateState; readonly atMs: number }
  >();
  const liveActivityLock = yield* Semaphore.make(1);
  // This process is the only writer, so the stored list is read once and written through.
  const devicesRef = yield* Ref.make<ReadonlyArray<StoredDevice> | null>(null);

  const loadDevices = Effect.gen(function* () {
    const cached = yield* Ref.get(devicesRef);
    if (cached !== null) return cached;
    const stored = yield* readDirectPushDevices(secrets);
    yield* Ref.set(devicesRef, stored);
    return stored;
  });

  const saveDevices = Effect.fnUntraced(function* (devices: ReadonlyArray<StoredDevice>) {
    yield* secrets.set(
      DIRECT_PUSH_DEVICES_SECRET,
      new TextEncoder().encode(encodeStoredDevices({ devices })),
    );
    yield* Ref.set(devicesRef, devices);
  });

  const removeDevices = Effect.fnUntraced(function* (deviceIds: ReadonlySet<string>) {
    if (deviceIds.size === 0) return;
    const devices = yield* loadDevices;
    yield* saveDevices(devices.filter((device) => !deviceIds.has(device.deviceId)));
  });

  const registerDevice: DirectPush["Service"]["registerDevice"] = Effect.fn(
    "DirectPush.registerDevice",
  )(function* (request) {
    const apnsConfigured = (yield* readApnsCredentials(secrets)) !== null;
    const devices = yield* loadDevices;
    const existing = devices.find((device) => device.deviceId === request.deviceId);
    // A reinstall keeps the APNs token but makes a new device id; one entry per token avoids double alerts.
    const others = devices.filter(
      (device) => device.deviceId !== request.deviceId && device.pushToken !== request.pushToken,
    );
    const { pushToken, bundleId, apsEnvironment } = request;
    // Android would need FCM; a device without a token or with alerts off only clears its entry.
    if (
      request.platform !== "ios" ||
      !pushToken ||
      !bundleId ||
      !apsEnvironment ||
      !request.preferences.notificationsEnabled
    ) {
      if (others.length !== devices.length) yield* saveDevices(others);
      return { apnsConfigured };
    }
    const registeredAt = DateTime.formatIso(yield* DateTime.now);
    const next = [
      ...others,
      {
        deviceId: request.deviceId,
        label: request.label,
        bundleId,
        apsEnvironment,
        pushToken,
        preferences: request.preferences,
        registeredAt,
        ...(existing?.activityPushToken === undefined
          ? {}
          : {
              activityPushToken: existing.activityPushToken,
              activityRegisteredAt: existing.activityRegisteredAt ?? registeredAt,
            }),
      },
    ]
      .toSorted((a, b) => b.registeredAt.localeCompare(a.registeredAt))
      .slice(0, MAX_DEVICES);
    yield* saveDevices(next);
    return { apnsConfigured };
  });

  const sendToDevices = Effect.fnUntraced(function* (
    state: RelayAgentActivityState,
    details: AlertDetails,
    quickReplies: DirectPushQuickReplies | undefined,
  ) {
    const devices = (yield* loadDevices).filter((device) => deviceWantsAlert(device, state.phase));
    if (devices.length === 0) return;
    const credentials = yield* readApnsCredentials(secrets);
    if (credentials === null) {
      yield* Effect.logWarning("direct push skipped; no APNs key. Run `t3 push key`.", {
        devices: devices.length,
      });
      return;
    }
    const alert = alertForState(state, details, quickReplies);
    const results = yield* Effect.forEach(
      devices,
      (device) =>
        apns
          .sendAlert(credentials, {
            token: device.pushToken,
            topic: device.bundleId,
            environment: device.apsEnvironment,
            alert,
          })
          .pipe(
            Effect.map((response) => ({ device, response })),
            Effect.catch((error) =>
              Effect.logWarning("direct push send failed", {
                deviceId: device.deviceId,
                error: error.message,
              }).pipe(Effect.as(null)),
            ),
          ),
      { concurrency: 4 },
    );
    const dead = new Set<string>();
    for (const result of results) {
      if (result === null || (result.response.status >= 200 && result.response.status < 300)) {
        continue;
      }
      if (result.response.reason !== null && PERMANENT_TOKEN_REASONS.has(result.response.reason)) {
        dead.add(result.device.deviceId);
      }
      yield* Effect.logWarning("APNs rejected a direct push", {
        deviceId: result.device.deviceId,
        status: result.response.status,
        reason: result.response.reason,
        droppingDevice: dead.has(result.device.deviceId),
      });
    }
    yield* removeDevices(dead);
    yield* Effect.logInfo("direct push sent", {
      threadId: state.threadId,
      phase: state.phase,
      quickReplies: alert.quickReplies?.buttons.length ?? 0,
      delivered: results.filter(
        (result) =>
          result !== null && result.response.status >= 200 && result.response.status < 300,
      ).length,
      attempted: devices.length,
    });
  });

  const setActivityToken = Effect.fnUntraced(function* (
    deviceId: string,
    activityPushToken: string | null,
  ) {
    const devices = yield* loadDevices;
    const registeredAt = DateTime.formatIso(yield* DateTime.now);
    yield* saveDevices(
      devices.map((device) => {
        if (device.deviceId !== deviceId) return device;
        const { activityPushToken: _token, activityRegisteredAt: _at, ...rest } = device;
        return activityPushToken === null
          ? rest
          : { ...rest, activityPushToken, activityRegisteredAt: registeredAt };
      }),
    );
  });

  const deliverLiveActivitiesUnsafe = Effect.fnUntraced(function* () {
    const devices = (yield* loadDevices).flatMap((device) =>
      device.activityPushToken === undefined ? [] : [{ device, token: device.activityPushToken }],
    );
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    for (const [threadId, state] of statesByThread) {
      if (!LiveActivity.isDisplayable(state, nowMs)) statesByThread.delete(threadId);
    }
    if (devices.length === 0) return;
    const aggregate = LiveActivity.makeAggregateState({
      states: [...statesByThread.values()],
      nowMs,
    });
    const sends = devices.flatMap(({ device, token }): ReadonlyArray<LiveActivitySend> => {
      const sent = sentByActivityToken.get(token) ?? null;
      const wanted = device.preferences.liveActivitiesEnabled;
      if (!wanted || aggregate === null) {
        const armedAt = Option.flatMap(
          Option.fromUndefinedOr(device.activityRegisteredAt),
          DateTime.make,
        );
        if (
          wanted &&
          Option.isSome(armedAt) &&
          nowMs - armedAt.value.epochMilliseconds < FRESHLY_ARMED_GRACE_MS
        ) {
          return [];
        }
        return [{ device, token, event: "end", state: null, highPriority: true }];
      }
      const quietTooLong =
        sent !== null && aggregate.activeCount > 0 && nowMs - sent.atMs >= QUIET_CARD_REFRESH_MS;
      if (
        !quietTooLong &&
        !LiveActivity.shouldUpdate({
          previous: sent?.aggregate ?? null,
          next: aggregate,
          lastSentAtMs: sent?.atMs ?? null,
          nowMs,
        })
      ) {
        return [];
      }
      return [
        {
          device,
          token,
          event: "update",
          state: aggregate,
          highPriority: sent === null || LiveActivity.isTransition(sent.aggregate, aggregate),
        },
      ];
    });
    if (sends.length === 0) return;
    const credentials = yield* readApnsCredentials(secrets);
    if (credentials === null) return;
    const nowSeconds = Math.floor(nowMs / 1_000);
    yield* Effect.forEach(
      sends,
      Effect.fnUntraced(function* (send: LiveActivitySend) {
        const push = LiveActivity.makeLiveActivityPush({ ...send, nowSeconds });
        const response = yield* apns
          .sendLiveActivity(credentials, {
            token: send.token,
            topic: send.device.bundleId,
            environment: send.device.apsEnvironment,
            priority: push.priority,
            payload: push.payload,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("direct push live activity send failed", {
                deviceId: send.device.deviceId,
                event: send.event,
                error: error.message,
              }).pipe(Effect.as(null)),
            ),
          );
        if (response === null) return;
        const delivered = response.status >= 200 && response.status < 300;
        const tokenIsDead =
          response.reason !== null && PERMANENT_TOKEN_REASONS.has(response.reason);
        if (delivered && send.state !== null && send.event === "update") {
          sentByActivityToken.set(send.token, { aggregate: send.state, atMs: nowMs });
        }
        if ((delivered && send.event === "end") || tokenIsDead) {
          sentByActivityToken.delete(send.token);
          yield* setActivityToken(send.device.deviceId, null);
        }
        if (!delivered) {
          yield* Effect.logWarning("APNs rejected a Live Activity push", {
            deviceId: send.device.deviceId,
            event: send.event,
            status: response.status,
            reason: response.reason,
            droppingCard: tokenIsDead,
          });
          return;
        }
        yield* Effect.logInfo("direct push live activity sent", {
          deviceId: send.device.deviceId,
          event: send.event,
          activeCount: send.state?.activeCount ?? 0,
        });
      }),
      { concurrency: 4, discard: true },
    );
  });

  const deliverLiveActivities = liveActivityLock
    .withPermit(deliverLiveActivitiesUnsafe())
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("direct push live activity failed", { cause }),
      ),
    );

  return DirectPush.of({
    registerDevice,
    unregisterDevice: Effect.fn("DirectPush.unregisterDevice")(function* (deviceId) {
      yield* removeDevices(new Set([deviceId]));
    }),
    hasDevices: loadDevices.pipe(
      Effect.map((devices) => devices.length > 0),
      Effect.orElseSucceed(() => false),
    ),
    publish: Effect.fn("DirectPush.publish")(function* (input) {
      const previous = lastPhaseByThread.get(input.threadId);
      if (input.state === null) {
        lastPhaseByThread.delete(input.threadId);
        statesByThread.delete(input.threadId);
      } else {
        lastPhaseByThread.set(input.threadId, input.state.phase);
        statesByThread.set(input.threadId, input.state);
        const state = input.state;
        const quickReplies = input.quickReplies ?? Effect.undefined;
        const summary = input.summary ?? Effect.undefined;
        const details = { lastReply: input.lastReply, requestText: input.requestText };
        yield* Effect.gen(function* () {
          const nowMs = (yield* DateTime.now).epochMilliseconds;
          if (!shouldAlertForState({ previous, state, startedAtMs, nowMs })) return;
          if (
            state.phase !== "completed" ||
            (input.quickReplies === undefined && input.summary === undefined)
          ) {
            yield* sendToDevices(state, details, yield* quickReplies);
            return;
          }
          yield* Effect.gen(function* () {
            const [replies, written] = yield* Effect.all([quickReplies, summary], {
              concurrency: 2,
            });
            // A run that started, or a question that came, while the buttons were readied makes
            // this alert old news.
            const latest = statesByThread.get(state.threadId);
            if (
              latest !== undefined &&
              (latest.phase !== state.phase || latest.updatedAt !== state.updatedAt)
            ) {
              yield* Effect.logInfo("direct push skipped; the thread moved on", {
                threadId: state.threadId,
                phase: state.phase,
              });
              return;
            }
            yield* sendToDevices(state, { ...details, summary: written }, replies);
          }).pipe(
            Effect.catchCause((cause) => Effect.logWarning("direct push failed", { cause })),
            (send) => FiberSet.run(alertsReadyingButtons, send),
          );
        }).pipe(Effect.catchCause((cause) => Effect.logWarning("direct push failed", { cause })));
      }
      yield* deliverLiveActivities;
    }),
    registerLiveActivity: Effect.fn("DirectPush.registerLiveActivity")(function* (request) {
      const device = (yield* loadDevices).find(
        (candidate) => candidate.deviceId === request.deviceId,
      );
      if (device === undefined) return { registered: false };
      if (device.activityPushToken !== request.activityPushToken) {
        if (device.activityPushToken !== undefined) {
          sentByActivityToken.delete(device.activityPushToken);
        }
        yield* setActivityToken(request.deviceId, request.activityPushToken);
      }
      // Paint a card the phone just started with this environment's rows right away.
      if (request.activityPushToken !== null) yield* deliverLiveActivities;
      return { registered: true };
    }),
    awaitAlerts: FiberSet.awaitEmpty(alertsReadyingButtons),
    agentActivity: Effect.gen(function* () {
      const nowMs = (yield* DateTime.now).epochMilliseconds;
      return LiveActivity.makeAggregateState({ states: [...statesByThread.values()], nowMs });
    }),
    sweepLiveActivities: deliverLiveActivities,
  });
});

export const layer = Layer.effect(
  DirectPush,
  Effect.gen(function* () {
    const directPush = yield* make;
    yield* directPush.sweepLiveActivities.pipe(
      Effect.repeat(Schedule.spaced(LIVE_ACTIVITY_SWEEP_INTERVAL)),
      Effect.forkScoped,
    );
    return directPush;
  }),
).pipe(Layer.provide(Apns.layer));
