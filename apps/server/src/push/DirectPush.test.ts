import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayAgentActivityState,
  RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Apns from "./apns.ts";
import * as DirectPush from "./DirectPush.ts";

const STARTED_AT_MS = Date.parse("2026-11-16T12:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-1");

function activity(
  phase: RelayAgentActivityState["phase"],
  updatedAt = "2026-11-16T12:01:00.000Z",
  threadId = THREAD_ID,
): RelayAgentActivityState {
  return {
    environmentId: EnvironmentId.make("env-1"),
    threadId,
    projectTitle: "t3code",
    threadTitle: "Fix the flaky test",
    phase,
    headline: "Agent update",
    modelTitle: "claude-opus-5-5",
    updatedAt,
    deepLink: `/threads/env-1/${threadId}`,
  };
}

const alerts = (
  previous: RelayAgentActivityState["phase"] | undefined,
  state: RelayAgentActivityState,
  nowMs = Date.parse("2026-11-16T12:01:30.000Z"),
) => DirectPush.shouldAlertForState({ previous, state, startedAtMs: STARTED_AT_MS, nowMs });

describe("shouldAlertForState", () => {
  it("alerts when a thread starts waiting on the user, and not again while it keeps waiting", () => {
    assert.isTrue(alerts("running", activity("waiting_for_approval")));
    assert.isTrue(alerts("waiting_for_approval", activity("waiting_for_input")));
    assert.isFalse(alerts("waiting_for_approval", activity("waiting_for_approval")));
  });

  it("does not replay a request raised before this server started", () => {
    assert.isFalse(alerts(undefined, activity("waiting_for_approval", "2026-11-16T11:59:00.000Z")));
    assert.isTrue(alerts(undefined, activity("waiting_for_approval", "2026-11-16T12:00:30.000Z")));
  });

  it("alerts a fresh completion or failure but not one older than two minutes", () => {
    assert.isTrue(alerts("running", activity("completed")));
    assert.isTrue(alerts("running", activity("failed")));
    assert.isFalse(
      alerts("running", activity("completed"), Date.parse("2026-11-16T12:04:00.000Z")),
    );
  });

  it("never alerts for work that is still running", () => {
    assert.isFalse(alerts(undefined, activity("starting")));
    assert.isFalse(alerts("starting", activity("running")));
    assert.isFalse(alerts("running", activity("stale")));
  });
});

const phone = (
  overrides: Partial<RelayDeviceRegistrationRequest> = {},
): RelayDeviceRegistrationRequest => ({
  deviceId: "phone-1",
  label: "iPhone",
  platform: "ios",
  iosMajorVersion: 26,
  bundleId: "com.example.t3fork",
  apsEnvironment: "production",
  pushToken: "token-1",
  preferences: {
    liveActivitiesEnabled: false,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
  ...overrides,
});

const makeDirectPush = Effect.fnUntraced(function* (
  respond: (request: Apns.ApnsAlertRequest) => Apns.ApnsResponse = () => ({
    status: 200,
    reason: null,
  }),
  respondToLiveActivity: (request: Apns.ApnsLiveActivityRequest) => Apns.ApnsResponse = () => ({
    status: 200,
    reason: null,
  }),
) {
  const values = new Map<string, Uint8Array>([
    [
      DirectPush.DIRECT_PUSH_APNS_CREDENTIALS_SECRET,
      new TextEncoder().encode(
        DirectPush.encodeStoredApnsCredentials({
          teamId: "ABCDE12345",
          keyId: "KEY1234567",
          privateKey: "unused by the recording sender",
        }),
      ),
    ],
  ]);
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(values.get(name))),
    create: (name, value) => Effect.sync(() => void values.set(name, value)),
    set: (name, value) => Effect.sync(() => void values.set(name, value)),
    remove: (name) => Effect.sync(() => void values.delete(name)),
    getOrCreateRandom: () => Effect.die("unused"),
  });
  const requests: Array<Apns.ApnsAlertRequest> = [];
  const liveActivityRequests: Array<Apns.ApnsLiveActivityRequest> = [];
  const push = yield* DirectPush.make.pipe(
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(
      Apns.ApnsSender,
      Apns.ApnsSender.of({
        sendAlert: (_credentials, request) =>
          Effect.sync(() => {
            requests.push(request);
            return respond(request);
          }),
        sendLiveActivity: (_credentials, request) =>
          Effect.sync(() => {
            liveActivityRequests.push(request);
            return respondToLiveActivity(request);
          }),
      }),
    ),
  );
  return { push, secrets, requests, liveActivityRequests };
});

describe("DirectPush", () => {
  it.effect(
    "drops a phone Apple reports as unregistered and keeps one that hit a server error",
    () =>
      Effect.gen(function* () {
        const { push, secrets, requests } = yield* makeDirectPush((request) =>
          request.token === "gone"
            ? { status: 410, reason: "Unregistered" }
            : { status: 500, reason: "InternalServerError" },
        );
        yield* push.registerDevice(phone({ deviceId: "old-phone", pushToken: "gone" }));
        yield* push.registerDevice(phone({ deviceId: "phone-1", pushToken: "flaky" }));

        yield* push.publish({ threadId: THREAD_ID, state: activity("waiting_for_approval") });

        assert.equal(requests.length, 2);
        const stored = yield* DirectPush.readDirectPushDevices(secrets);
        assert.deepStrictEqual(
          stored.map((device) => device.deviceId),
          ["phone-1"],
        );
      }),
  );

  it.effect("keeps one entry per push token when the app is reinstalled", () =>
    Effect.gen(function* () {
      const { push, requests } = yield* makeDirectPush();
      yield* push.registerDevice(phone({ deviceId: "before-reinstall" }));
      yield* push.registerDevice(phone({ deviceId: "after-reinstall" }));

      yield* push.publish({ threadId: THREAD_ID, state: activity("waiting_for_input") });

      assert.equal(requests.length, 1);
    }),
  );

  it.effect("skips phases the phone turned off and forgets a phone that turns alerts off", () =>
    Effect.gen(function* () {
      const { push, secrets, requests } = yield* makeDirectPush();
      const preferences = { ...phone().preferences, notifyOnCompletion: false };
      yield* push.registerDevice(phone({ preferences }));

      yield* push.publish({ threadId: THREAD_ID, state: activity("completed") });
      assert.equal(requests.length, 0);
      const otherThread = ThreadId.make("thread-2");
      yield* push.publish({
        threadId: otherThread,
        state: activity("waiting_for_approval", undefined, otherThread),
      });
      assert.deepStrictEqual(
        requests.map((request) => request.alert.body),
        ["Approval: t3code"],
      );

      yield* push.registerDevice(
        phone({ preferences: { ...preferences, notificationsEnabled: false } }),
      );
      assert.isFalse(yield* push.hasDevices);
      assert.deepStrictEqual(yield* DirectPush.readDirectPushDevices(secrets), []);
    }),
  );
});

describe("quick-reply buttons", () => {
  const buttons = {
    key: "alert-1",
    runId: RunId.make("run-1"),
    buttons: [
      { id: "pill.0", title: "Merge it" },
      { id: "settle", title: "Settle" },
    ],
  };

  it.effect(
    "waits for a completion's buttons without holding up the publish, then sends them",
    () =>
      Effect.gen(function* () {
        const { push, requests } = yield* makeDirectPush();
        yield* push.registerDevice(phone());
        const ready = yield* Deferred.make<typeof buttons>();

        yield* push.publish({
          threadId: THREAD_ID,
          state: activity("completed"),
          quickReplies: Deferred.await(ready),
        });
        assert.equal(requests.length, 0);

        yield* Deferred.succeed(ready, buttons);
        yield* push.awaitAlerts;
        assert.deepStrictEqual(
          requests.map((request) => request.alert.quickReplies?.buttons.map((b) => b.id)),
          [["pill.0", "settle"]],
        );
      }),
  );

  it.effect("drops a completion alert when the thread starts new work while it waits", () =>
    Effect.gen(function* () {
      const { push, requests } = yield* makeDirectPush();
      yield* push.registerDevice(phone());
      const ready = yield* Deferred.make<typeof buttons>();

      yield* push.publish({
        threadId: THREAD_ID,
        state: activity("completed"),
        quickReplies: Deferred.await(ready),
      });
      yield* push.publish({
        threadId: THREAD_ID,
        state: activity("running", "2026-11-16T12:01:03.000Z"),
      });
      yield* Deferred.succeed(ready, buttons);
      yield* push.awaitAlerts;

      assert.equal(requests.length, 0);
    }),
  );

  it.effect("sends a question's buttons with its alert right away", () =>
    Effect.gen(function* () {
      const { push, requests } = yield* makeDirectPush();
      yield* push.registerDevice(phone());
      yield* push.publish({
        threadId: THREAD_ID,
        state: activity("waiting_for_input"),
        quickReplies: Effect.succeed({
          key: "alert-2",
          requestId: RuntimeRequestId.make("request-1"),
          questionId: "deploy",
          buttons: [{ id: "choice.0", title: "Yes" }],
        }),
      });
      assert.deepStrictEqual(
        requests.map((request) => request.alert.quickReplies?.buttons.map((b) => b.title)),
        [["Yes"]],
      );
    }),
  );
});

describe("completion alert text", () => {
  it.effect("opens a completion alert with what the run said it did", () =>
    Effect.gen(function* () {
      const { push, requests } = yield* makeDirectPush();
      yield* push.registerDevice(phone());
      yield* push.publish({
        threadId: THREAD_ID,
        state: activity("completed"),
        lastReply:
          "## Summary\n\nThe flaky test was a **race** in `startServer`; it now waits for the port. CI is green.",
      });
      const failedThread = ThreadId.make("thread-2");
      yield* push.publish({
        threadId: failedThread,
        state: activity("failed", undefined, failedThread),
        lastReply: "I started on it.",
      });

      assert.deepStrictEqual(
        requests.map((request) => request.alert.body),
        ["The flaky test was a race in startServer; it now waits for the port.", "Failed: t3code"],
      );
    }),
  );

  it("skips headings, bold labels, code and tables, and adds a second sentence to a short first", () => {
    assert.equal(
      DirectPush.replySummary(
        "**What changed**\n\n```ts\nconst x = 1;\n```\n\nDone. Live Activities ship in [the PR](https://example.com/1) once it merges.\n\n| a | b |",
      ),
      "Done. Live Activities ship in the PR once it merges.",
    );
    assert.isUndefined(DirectPush.replySummary("```\nonly code\n```"));
  });

  it("caps a long opening sentence at about four lines", () => {
    const summary = DirectPush.replySummary(`${"word ".repeat(80)}end.`);
    assert.isAtMost(summary?.length ?? 0, 180);
    assert.isTrue(summary?.endsWith("..."));
  });
});

describe("alert text from the run or the request", () => {
  it.effect("prefers the model's summary, and falls back to the reply when it has none", () =>
    Effect.gen(function* () {
      const { push, requests } = yield* makeDirectPush();
      yield* push.registerDevice(phone());
      const reply =
        "Rebased the branch onto main and pushed it. Then detail nobody reads on a phone.";
      yield* push.publish({
        threadId: THREAD_ID,
        state: activity("completed"),
        lastReply: reply,
        summary: Effect.succeed("Rebased and pushed; CI is running."),
      });
      const secondThread = ThreadId.make("thread-2");
      yield* push.publish({
        threadId: secondThread,
        state: activity("completed", undefined, secondThread),
        lastReply: reply,
        summary: Effect.undefined,
      });
      yield* push.awaitAlerts;

      assert.deepStrictEqual(
        requests.map((request) => request.alert.body),
        ["Rebased and pushed; CI is running.", "Rebased the branch onto main and pushed it."],
      );
    }),
  );

  it.effect("shows a waiting thread's question instead of its project", () =>
    Effect.gen(function* () {
      const { push, requests } = yield* makeDirectPush();
      yield* push.registerDevice(phone());
      yield* push.publish({
        threadId: THREAD_ID,
        state: activity("waiting_for_input"),
        requestText: "Merge the fix once CI passes?",
      });
      const secondThread = ThreadId.make("thread-2");
      yield* push.publish({
        threadId: secondThread,
        state: activity("waiting_for_approval", undefined, secondThread),
      });

      assert.deepStrictEqual(
        requests.map((request) => request.alert.body),
        ["Merge the fix once CI passes?", "Approval: t3code"],
      );
    }),
  );
});

interface CardContent {
  readonly event: string;
  readonly subtitle: string | null;
  readonly activeCount: number | null;
  readonly rows: ReadonlyArray<string>;
}

// What the phone's card shows after a push: the event and the rows inside content-state.
function cardContent(request: Apns.ApnsLiveActivityRequest): CardContent {
  const aps = (
    request.payload as {
      readonly aps: {
        readonly event: string;
        readonly "content-state"?: { readonly props: string };
      };
    }
  ).aps;
  const props = aps["content-state"]
    ? (JSON.parse(aps["content-state"].props) as {
        readonly subtitle: string;
        readonly activeCount: number;
        readonly activities: ReadonlyArray<{ readonly threadId: string; readonly status: string }>;
      })
    : null;
  return {
    event: aps.event,
    subtitle: props?.subtitle ?? null,
    activeCount: props?.activeCount ?? null,
    rows: props?.activities.map((row) => `${row.threadId}: ${row.status}`) ?? [],
  };
}

const NOW = "2026-11-16T12:01:00.000Z";
const at = (iso: string) => TestClock.setTime(Date.parse(iso));
const cardPhone = phone({
  preferences: { ...phone().preferences, liveActivitiesEnabled: true },
});

describe("DirectPush Live Activity card", () => {
  it.effect("shows this computer's threads and repaints only when the card would change", () =>
    Effect.gen(function* () {
      yield* at(NOW);
      const { push, liveActivityRequests } = yield* makeDirectPush();
      yield* push.registerDevice(cardPhone);
      yield* push.publish({ threadId: THREAD_ID, state: activity("running", NOW) });

      const result = yield* push.registerLiveActivity({
        deviceId: "phone-1",
        activityPushToken: "card-1",
      });
      assert.isTrue(result.registered);
      yield* push.publish({ threadId: THREAD_ID, state: activity("running", NOW) });
      yield* push.publish({
        threadId: THREAD_ID,
        state: activity("waiting_for_approval", "2026-11-16T12:01:05.000Z"),
      });

      assert.deepStrictEqual(liveActivityRequests.map(cardContent), [
        {
          event: "update",
          subtitle: "Agent work in progress",
          activeCount: 1,
          rows: ["thread-1: Working"],
        },
        {
          event: "update",
          subtitle: "Agent work in progress",
          activeCount: 1,
          rows: ["thread-1: Approval"],
        },
      ]);
      assert.deepStrictEqual(
        liveActivityRequests.map((request) => [request.token, request.topic, request.priority]),
        [
          ["card-1", "com.example.t3fork", "10"],
          ["card-1", "com.example.t3fork", "10"],
        ],
      );
    }),
  );

  it.effect("keeps finished work on the card for 15 minutes, then ends it", () =>
    Effect.gen(function* () {
      yield* at(NOW);
      const { push, secrets, liveActivityRequests } = yield* makeDirectPush();
      yield* push.registerDevice(cardPhone);
      yield* push.registerLiveActivity({ deviceId: "phone-1", activityPushToken: "card-1" });
      yield* push.publish({ threadId: THREAD_ID, state: activity("running", NOW) });
      yield* push.publish({ threadId: THREAD_ID, state: activity("completed", NOW) });

      yield* at("2026-11-16T12:10:00.000Z");
      yield* push.sweepLiveActivities;
      yield* at("2026-11-16T12:16:30.000Z");
      yield* push.sweepLiveActivities;
      yield* push.sweepLiveActivities;

      assert.deepStrictEqual(
        liveActivityRequests.map((request) => cardContent(request).event),
        ["update", "update", "end"],
      );
      assert.deepStrictEqual(cardContent(liveActivityRequests[1]!), {
        event: "update",
        subtitle: "Agent work completed",
        activeCount: 0,
        rows: ["thread-1: Done"],
      });
      const [stored] = yield* DirectPush.readDirectPushDevices(secrets);
      assert.isUndefined(stored?.activityPushToken);
      assert.isNull(yield* push.agentActivity);
    }),
  );

  it.effect("gives a card started with nothing to show two minutes before ending it", () =>
    Effect.gen(function* () {
      yield* at(NOW);
      const { push, liveActivityRequests } = yield* makeDirectPush();
      yield* push.registerDevice(cardPhone);
      yield* push.registerLiveActivity({ deviceId: "phone-1", activityPushToken: "card-1" });

      yield* at("2026-11-16T12:02:30.000Z");
      yield* push.sweepLiveActivities;
      assert.equal(liveActivityRequests.length, 0);

      yield* at("2026-11-16T12:03:30.000Z");
      yield* push.sweepLiveActivities;
      assert.deepStrictEqual(liveActivityRequests.map(cardContent), [
        { event: "end", subtitle: null, activeCount: null, rows: [] },
      ]);
    }),
  );

  it.effect("re-sends a quiet card every five minutes so it never shows as stale", () =>
    Effect.gen(function* () {
      yield* at(NOW);
      const { push, liveActivityRequests } = yield* makeDirectPush();
      yield* push.registerDevice(cardPhone);
      yield* push.registerLiveActivity({ deviceId: "phone-1", activityPushToken: "card-1" });
      yield* push.publish({ threadId: THREAD_ID, state: activity("running", NOW) });

      yield* at("2026-11-16T12:04:00.000Z");
      yield* push.sweepLiveActivities;
      yield* at("2026-11-16T12:06:30.000Z");
      yield* push.sweepLiveActivities;

      assert.deepStrictEqual(
        liveActivityRequests.map((request) => [cardContent(request).event, request.priority]),
        [
          ["update", "10"],
          ["update", "5"],
        ],
      );
    }),
  );

  it.effect("forgets a card Apple rejects but keeps sending the phone banners", () =>
    Effect.gen(function* () {
      yield* at(NOW);
      const { push, secrets, requests, liveActivityRequests } = yield* makeDirectPush(
        undefined,
        () => ({ status: 400, reason: "BadDeviceToken" }),
      );
      yield* push.registerDevice(cardPhone);
      yield* push.registerLiveActivity({ deviceId: "phone-1", activityPushToken: "card-1" });
      yield* push.publish({ threadId: THREAD_ID, state: activity("running", NOW) });
      yield* push.publish({ threadId: THREAD_ID, state: activity("waiting_for_input", NOW) });

      // Registering with nothing to show sends nothing; Apple rejects the running update.
      assert.equal(liveActivityRequests.length, 1);
      assert.deepStrictEqual(
        requests.map((request) => request.alert.body),
        ["Input: t3code"],
      );
      const [stored] = yield* DirectPush.readDirectPushDevices(secrets);
      assert.equal(stored?.pushToken, "token-1");
      assert.isUndefined(stored?.activityPushToken);
    }),
  );

  it.effect("keeps the card across the phone re-registering, and drops it when cleared", () =>
    Effect.gen(function* () {
      yield* at(NOW);
      const { push, liveActivityRequests } = yield* makeDirectPush();
      yield* push.registerDevice(cardPhone);
      yield* push.registerLiveActivity({ deviceId: "phone-1", activityPushToken: "card-1" });
      yield* push.registerDevice(cardPhone);
      yield* push.publish({ threadId: THREAD_ID, state: activity("running", NOW) });

      yield* push.registerLiveActivity({ deviceId: "phone-1", activityPushToken: null });
      yield* push.publish({ threadId: THREAD_ID, state: activity("waiting_for_input", NOW) });

      assert.deepStrictEqual(
        liveActivityRequests.map((request) => cardContent(request).rows),
        [["thread-1: Working"]],
      );
    }),
  );

  it.effect("asks a phone this computer has never seen to register first", () =>
    Effect.gen(function* () {
      const { push } = yield* makeDirectPush();
      const result = yield* push.registerLiveActivity({
        deviceId: "unknown-phone",
        activityPushToken: "card-1",
      });
      assert.isFalse(result.registered);
    }),
  );
});
