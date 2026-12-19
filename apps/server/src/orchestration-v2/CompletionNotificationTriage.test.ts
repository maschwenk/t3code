import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  CompletionNotificationTriage,
  completionTriageSubject,
  earlierTriageRunIds,
  layer,
  triageVerdict,
} from "./CompletionNotificationTriage.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const REQUEST_ID = MessageId.make("message:request");
const RUN_ID = RunId.make("run:current");
const run = { id: RUN_ID, status: "completed" as const, userMessageId: REQUEST_ID };

function request(overrides: {
  createdBy: "user" | "agent" | "system";
  scheduled?: boolean;
  wokenBy?: "monitor" | "command";
}) {
  return {
    id: REQUEST_ID,
    runId: RUN_ID,
    role: "user" as const,
    text: "Check CI on the PR and report anything new.",
    streaming: false,
    createdBy: overrides.createdBy,
    ...(overrides.scheduled ? { scheduledTaskId: ScheduledTaskId.make("task:ci") } : {}),
    ...(overrides.wokenBy
      ? {
          notification: {
            source: { kind: overrides.wokenBy },
            outcome: "completed" as const,
            summary: "Woke the agent",
          },
        }
      : {}),
  };
}

function reply(id: string, text: string, options: { runId?: RunId; streaming?: boolean } = {}) {
  return {
    id: MessageId.make(id),
    runId: options.runId ?? RUN_ID,
    role: "assistant" as const,
    text,
    streaming: options.streaming ?? false,
    createdBy: "agent" as const,
  };
}

describe("completionTriageSubject", () => {
  it("alerts without asking when the user typed the request", () => {
    assert.isNull(
      completionTriageSubject(run, [request({ createdBy: "user" }), reply("message:a", "Done.")]),
    );
  });

  it("triages scheduled check-ins and agent wake-ups on the last finished reply", () => {
    const messages = [
      reply("message:early", "Looking at CI now."),
      reply("message:final", "No new failures; 3 jobs still running."),
      reply("message:blank", "  "),
      reply("message:streaming", "Partial", { streaming: true }),
    ];
    const expected = {
      request: "Check CI on the PR and report anything new.",
      reply: "No new failures; 3 jobs still running.",
      earlierReplies: [],
    };
    assert.deepStrictEqual(
      completionTriageSubject(run, [request({ createdBy: "user", scheduled: true }), ...messages]),
      { ...expected, scheduled: true, check: true },
    );
    assert.deepStrictEqual(
      completionTriageSubject(run, [request({ createdBy: "agent" }), ...messages]),
      { ...expected, scheduled: false, check: false },
    );
  });

  it("counts a watch's wake-up as a check, but not the agent's own background work finishing", () => {
    const answer = reply("message:final", "Done: Talos now needs one approval.");
    const watch = completionTriageSubject(run, [
      request({ createdBy: "agent", wokenBy: "monitor" }),
      answer,
    ]);
    const backgroundCommand = completionTriageSubject(run, [
      request({ createdBy: "agent", wokenBy: "command" }),
      answer,
    ]);
    assert.strictEqual(watch?.check, true);
    assert.strictEqual(backgroundCommand?.check, false);
  });

  it("shows the model what earlier check-ins already reported, newest first", () => {
    const previous = RunId.make("run:previous");
    const silent = RunId.make("run:silent");
    const oldest = RunId.make("run:oldest");
    const subject = completionTriageSubject(
      run,
      [
        reply("message:oldest", "All green. Datadog check needs you to reconnect Charon.", {
          runId: oldest,
        }),
        reply("message:silent-blank", " ", { runId: silent }),
        reply("message:previous-early", "Checking builds.", { runId: previous }),
        reply("message:previous", "All green.", { runId: previous }),
        request({ createdBy: "user", scheduled: true }),
        reply("message:final", "All green. Datadog check still needs Charon."),
      ],
      [previous, silent, oldest],
    );
    assert.deepStrictEqual(subject?.reply, "All green. Datadog check still needs Charon.");
    assert.deepStrictEqual(subject?.earlierReplies, [
      "All green.",
      "All green. Datadog check needs you to reconnect Charon.",
    ]);
  });

  it("alerts without asking when there is nothing to judge", () => {
    const wake = request({ createdBy: "system" });
    assert.isNull(completionTriageSubject(run, [wake]));
    assert.isNull(
      completionTriageSubject({ ...run, status: "failed" }, [wake, reply("message:a", "Broke.")]),
    );
    assert.isNull(completionTriageSubject(undefined, [wake, reply("message:a", "Done.")]));
    assert.isNull(
      completionTriageSubject(run, [
        wake,
        reply("message:other-run", "Done.", { runId: RunId.make("run:other") }),
      ]),
    );
  });
});

/** A service whose every call fails, for dependencies a test expects to go unused. */
const unusedService = <T extends object>(name: string): T =>
  new Proxy({} as T, {
    get: (_, property) => () => Effect.die(`unexpected ${name}.${String(property)} call`),
  });

describe("CompletionNotificationTriage", () => {
  // Reading the thread or asking the model would fail, and a failed verdict alerts.
  const unread = layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ notificationTriage: true }),
        Layer.succeed(
          ThreadManagementService.ThreadManagementService,
          unusedService<ThreadManagementService.ThreadManagementService["Service"]>("threads"),
        ),
        Layer.succeed(
          ProjectStore.ProjectStoreV2,
          unusedService<ProjectStore.ProjectStoreV2["Service"]>("projects"),
        ),
        Layer.succeed(
          TextGeneration.TextGeneration,
          unusedService<TextGeneration.TextGeneration["Service"]>("textGeneration"),
        ),
      ),
    ),
  );

  it.effect("decides an agent factory thread's run without reading it or asking the model", () =>
    Effect.gen(function* () {
      const triage = yield* CompletionNotificationTriage;
      const verdict = yield* triage.judge({
        threadId: ThreadId.make("factory-task:export:worker:1"),
        runId: RUN_ID,
      });
      // No buzz, and the run stays in view as it was.
      assert.deepStrictEqual(verdict, { notify: false, quiet: false });
    }).pipe(Effect.provide(unread)),
  );
});

describe("triageVerdict", () => {
  it("hides only a check the model found nothing new in", () => {
    assert.deepStrictEqual(triageVerdict(false, { check: true }), { notify: false, quiet: true });
    // The answer to work someone is waiting on stays in the thread even when it does not buzz.
    assert.deepStrictEqual(triageVerdict(false, { check: false }), { notify: false, quiet: false });
    assert.deepStrictEqual(triageVerdict(true, { check: true }), { notify: true, quiet: false });
    assert.deepStrictEqual(triageVerdict(true, { check: false }), { notify: true, quiet: false });
  });
});

describe("earlierTriageRunIds", () => {
  it("picks the three runs just before the completed one, newest first", () => {
    const runs = [5, 1, 4, 2, 6, 3].map((ordinal) => ({
      id: RunId.make(`run:${ordinal}`),
      ordinal,
    }));
    assert.deepStrictEqual(earlierTriageRunIds({ ordinal: 5 }, runs), [
      RunId.make("run:4"),
      RunId.make("run:3"),
      RunId.make("run:2"),
    ]);
    assert.deepStrictEqual(earlierTriageRunIds({ ordinal: 2 }, runs), [RunId.make("run:1")]);
    assert.deepStrictEqual(earlierTriageRunIds(undefined, runs), []);
  });
});
