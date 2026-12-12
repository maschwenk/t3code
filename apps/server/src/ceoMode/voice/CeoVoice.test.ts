import {
  type CeoActInput,
  type CeoActResult,
  type CeoCard,
  type CeoStreamItem,
  type CeoVoiceClientEvent,
  type CeoVoiceServerEvent,
  CEO_QUESTION_UNREAD_REASON,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as SecretResolver from "../../secrets/SecretResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CeoMode from "../CeoMode.ts";
import * as CeoVoice from "./CeoVoice.ts";
import {
  CeoVoiceClaude,
  CeoVoiceClaudeError,
  type ClaudeMessage,
  type ClaudeReply,
} from "./CeoVoiceClaude.ts";
import * as CeoVoiceStore from "./CeoVoiceStore.ts";
import { type LiveEnd, type LiveOpenInput, LiveVoiceTransport } from "./LiveVoiceLink.ts";
import type { VoiceToolCall } from "./voiceActions.ts";
import { type LiveServerEvent, pcmDurationMs } from "./voiceProtocol.ts";
import { SLACK_OPTIONS, voiceBrief, voiceCard } from "./voiceTestCards.ts";

/** One session the fake endpoint opened: what it was sent, and how often it was closed. */
interface FakeLive {
  readonly input: LiveOpenInput;
  readonly sent: Array<Readonly<Record<string, unknown>>>;
  closes: number;
  /** An event from the endpoint. */
  readonly push: (event: LiveServerEvent) => Effect.Effect<void>;
  /** The endpoint ends the session on its own. */
  readonly finish: (end: LiveEnd) => Effect.Effect<void>;
}

interface ScriptedReply {
  readonly calls: ReadonlyArray<VoiceToolCall>;
  readonly text?: string;
  /** Holds the reply until released, so the request stays in flight. */
  readonly gate?: Deferred.Deferred<void>;
}

/** Everything the fakes saw: sessions opened, requests Claude got, actions taken. */
interface World {
  readonly links: Array<FakeLive>;
  readonly replies: Array<ScriptedReply>;
  readonly prompts: Array<ReadonlyArray<ClaudeMessage>>;
  readonly acts: Array<CeoActInput>;
  readonly results: Map<string, CeoActResult>;
}

const makeWorld = (): World => ({
  links: [],
  replies: [],
  prompts: [],
  acts: [],
  results: new Map(),
});

let nextCall = 0;
const toolCall = (name: string, input: unknown): VoiceToolCall => ({
  id: `toolu_${++nextCall}`,
  name,
  input,
});

/** `lines` sends the lines after the first, when a test needs the line to change. */
const layerVoice = (
  world: World,
  dailyCapUsd = 20,
  lines?: Queue.Queue<CeoStreamItem>,
  card: CeoCard = voiceCard(),
) => {
  const line: CeoStreamItem = {
    kind: "line",
    line: {
      asOf: "2026-12-10T15:00:00.000Z",
      cards: [card],
      toGo: 1,
      working: 0,
      pending: [],
      notes: [],
    },
  };
  const ceoMode = CeoMode.CeoMode.of({
    subscribe: Stream.make(line).pipe(
      Stream.concat(lines === undefined ? Stream.never : Stream.fromQueue(lines)),
    ),
    // Like CEO mode itself, a repeated action id gets its first answer back instead of acting.
    act: (input) =>
      Effect.sync(() => {
        world.acts.push(input);
        const known = world.results.get(input.clientActionId);
        if (known !== undefined) return known;
        const result: CeoActResult =
          input.action.kind === "skip"
            ? { outcome: "done" }
            : {
                outcome: "pending",
                actionId: `ceo-${input.clientActionId}`,
                commitsAt: "2026-12-10T15:00:05.000Z",
                summary: input.action.kind,
              };
        world.results.set(input.clientActionId, result);
        return result;
      }),
    undo: () => Effect.die("undo is not used here"),
  });
  const claude = CeoVoiceClaude.of({
    ask: (messages) =>
      Effect.gen(function* () {
        const reply = world.replies[world.prompts.length];
        world.prompts.push(messages);
        if (reply === undefined) return yield* new CeoVoiceClaudeError({ detail: "no reply" });
        if (reply.gate !== undefined) yield* Deferred.await(reply.gate);
        const text = reply.text ?? "";
        return {
          route: "http",
          stopReason: reply.calls.length > 0 ? "tool_use" : "end_turn",
          content: [
            ...(text === "" ? [] : [{ type: "text", text }]),
            ...reply.calls.map((call) => ({ type: "tool_use", ...call })),
          ],
          toolCalls: reply.calls,
          text,
          ms: 100,
        } satisfies ClaudeReply;
      }),
  });
  const transport = LiveVoiceTransport.of({
    open: (input) =>
      Effect.gen(function* () {
        const ended = yield* Deferred.make<LiveEnd>();
        const fake: FakeLive = {
          input,
          sent: [],
          closes: 0,
          push: (event) => input.onEvent(event),
          finish: (end) => Deferred.succeed(ended, end).pipe(Effect.asVoid),
        };
        world.links.push(fake);
        return {
          sessionId: `live_${world.links.length}`,
          send: (event) =>
            Effect.sync(() => {
              fake.sent.push(event);
            }),
          close: Effect.sync(() => {
            fake.closes += 1;
          }).pipe(
            Effect.andThen(Deferred.succeed(ended, { seconds: null, reason: "client_closed" })),
            Effect.asVoid,
          ),
          ended: Deferred.await(ended),
        };
      }),
  });
  return CeoVoice.layer.pipe(
    Layer.provide(Layer.succeed(CeoMode.CeoMode, ceoMode)),
    Layer.provide(Layer.succeed(CeoVoiceClaude, claude)),
    Layer.provide(Layer.succeed(LiveVoiceTransport, transport)),
    Layer.provide(CeoVoiceStore.layer),
    Layer.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
    Layer.provide(
      SecretResolver.layer.pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        ceoModeEnabled: true,
        ceoVoice: { endpointUrl: "https://voice.example.test", apiKey: "test-key", dailyCapUsd },
      }),
    ),
    Layer.provide(SqlitePersistence.layerMemory),
  );
};

/** Moves the test clock on in small steps, letting the session's fibers run in between. */
const advance = (ms: number) =>
  Effect.gen(function* () {
    for (let at = 0; at < ms; at += 100) {
      yield* TestClock.adjust("100 millis");
      for (let spin = 0; spin < 5; spin++) yield* Effect.yieldNow;
    }
  });

const until = (what: string, check: () => boolean, maxMs = 10_000) =>
  Effect.gen(function* () {
    for (let waited = 0; !check(); waited += 100) {
      if (waited >= maxMs) return yield* Effect.die(`timed out waiting for ${what}`);
      yield* advance(100);
    }
  });

const linkAt = (world: World, index: number) =>
  Effect.suspend(() => {
    const live = world.links[index];
    return live === undefined ? Effect.die(`no voice session ${index}`) : Effect.succeed(live);
  });

/** 100 ms of PCM16 at 24 kHz; `speech` is the client's own voice detector. */
const PCM_100_MS = Buffer.alloc(4_800).toString("base64");
const audio = (speech: boolean): CeoVoiceClientEvent => ({
  type: "audio",
  pcm: PCM_100_MS,
  speech,
});

/** A client of `ceo.voice.connect`; `stall` makes it stop reading, like a half-open socket. */
const client = (voiceSessionId: string, mode: "talk" | "read" = "talk") =>
  Effect.gen(function* () {
    const voice = yield* CeoVoice.CeoVoice;
    const events: Array<CeoVoiceServerEvent> = [];
    const never = yield* Deferred.make<void>();
    let stalled = false;
    yield* voice.connect({ voiceSessionId, mode, source: "web" }).pipe(
      Stream.runForEach((event) =>
        stalled
          ? Deferred.await(never)
          : Effect.sync(() => {
              events.push(event);
            }),
      ),
      Effect.ignore,
      Effect.forkChild,
    );
    let seq = 0;
    const states = () => events.flatMap((event) => (event.type === "state" ? [event.state] : []));
    yield* until(`${voiceSessionId} to go live`, () => states().includes("live"));
    return {
      states,
      events: () => events,
      send: (...batch: ReadonlyArray<CeoVoiceClientEvent>) =>
        voice.send({ voiceSessionId, seq: seq++, events: batch }),
      stall: () => {
        stalled = true;
      },
    };
  });

/** What the session sent the voice under one kind of event id, such as `card` or `result`. */
const sentOf = (live: FakeLive, kind: string) =>
  live.sent.filter(
    (event) => typeof event.event_id === "string" && event.event_id.startsWith(`${kind}_`),
  );

const cardRead = (live: FakeLive) => sentOf(live, "card").length > 0;

/** 100 ms of silence from the endpoint, which streams it between answers. */
const OUTPUT_SILENCE: LiveServerEvent = {
  type: "session.output_audio.delta",
  delta: Buffer.alloc(4_800).toString("base64"),
};

/** 100 ms of the voice's speech from the endpoint. */
const OUTPUT_SPEECH: LiveServerEvent = {
  type: "session.output_audio.delta",
  delta: Buffer.alloc(4_800, 0x40).toString("base64"),
};

describe("CEO mode voice session", () => {
  it.effect("acts only on the newer request when the user talks over one still in flight", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      world.replies.push(
        { calls: [toolCall("option", { number: 1, readback: "Merging." })], gate },
        { calls: [toolCall("skip", { readback: "Skipping it." })] },
      );
      const user = yield* client("voice-a");
      const live = yield* linkAt(world, 0);
      yield* until("the card to be read", () => cardRead(live));
      yield* live.push({ type: "session.input_transcript.delta", delta: "Go with option one." });
      yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
      yield* until("Claude to get the request", () => world.prompts.length === 1);

      // Before Claude answers, the user takes it back, and the voice hands that on too.
      yield* user.send(audio(true), audio(true), audio(true));
      yield* live.push({ type: "session.input_transcript.delta", delta: " Wait, skip this one." });
      yield* user.send(audio(false));
      yield* live.push({ type: "session.delegation.created", delegation: { id: "del_2" } });
      yield* until("the newer request to act", () => world.acts.length > 0);
      yield* Deferred.succeed(gate, undefined);
      yield* advance(5_000);

      assert.deepStrictEqual(
        world.acts.map((act) => act.action.kind),
        ["skip"],
      );
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect(
    "decides a talked-over request again with the user's words when no newer one comes",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        world.replies.push(
          { calls: [toolCall("option", { number: 1, readback: "Merging." })], gate },
          { calls: [], text: "What should I do instead?" },
        );
        const user = yield* client("voice-b");
        const live = yield* linkAt(world, 0);
        yield* until("the card to be read", () => cardRead(live));
        yield* live.push({ type: "session.input_transcript.delta", delta: "Go with option one." });
        yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
        yield* until("Claude to get the request", () => world.prompts.length === 1);

        // "No wait" is not handed on, so the first answer must not act on its own.
        yield* user.send(audio(true), audio(true));
        yield* live.push({ type: "session.input_transcript.delta", delta: " No wait." });
        yield* user.send(audio(false));
        yield* advance(300);
        yield* Deferred.succeed(gate, undefined);
        yield* until("Claude to decide it again", () => world.prompts.length === 2);
        yield* advance(3_000);

        assert.deepStrictEqual(world.acts, []);
        const decidedAgain = world.prompts[1]?.[0]?.content;
        assert.include(typeof decidedAgain === "string" ? decidedAgain : "", "No wait.");
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "gives a client that reconnects with the same id new action ids, and closes its old voice session",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        world.replies.push(
          { calls: [toolCall("option", { number: 1, readback: "Merging." })] },
          { calls: [toolCall("option", { number: 2, readback: "Merging, check tomorrow." })] },
        );
        const first = yield* client("voice-c");
        const oldLive = yield* linkAt(world, 0);
        yield* until("the card to be read", () => cardRead(oldLive));
        yield* oldLive.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
        yield* until("the first action", () => world.acts.length === 1);

        // Its socket goes half-open: the next event never gets read, so it reconnects with the same id.
        first.stall();
        yield* oldLive.push({ type: "session.usage.updated", usage: { seconds: 5 } });
        yield* advance(500);
        yield* client("voice-c");
        const newLive = yield* linkAt(world, 1);
        yield* until("the old voice session to close", () => oldLive.closes > 0);
        yield* until("the card to be read again", () => cardRead(newLive));
        yield* newLive.push({ type: "session.delegation.created", delegation: { id: "del_2" } });
        yield* until("the second action", () => world.acts.length === 2);

        const [one, two] = world.acts;
        assert.notStrictEqual(one?.clientActionId, two?.clientActionId);
        assert.deepStrictEqual(
          world.acts.map((act) => act.action),
          [
            { kind: "option", index: 0 },
            { kind: "option", index: 1 },
          ],
        );
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect("keeps a session that wakes after another spent the day's cap in text mode", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      // $0.10 buys 120 s: the first session's quiet minute, then most of a minute for the second.
      const early = yield* client("voice-d");
      yield* until("the first session to hang up", () => early.states().includes("asleep"), 70_000);
      const late = yield* client("voice-e");
      yield* until(
        "the second session to reach the cap",
        () => late.states().includes("capped"),
        70_000,
      );

      yield* early.send(audio(true), audio(true));
      yield* until("the first session to wake", () => early.states().at(-1) !== "asleep");
      yield* advance(2_000);

      assert.strictEqual(early.states().at(-1), "capped");
      assert.strictEqual(world.links.length, 2);
    }).pipe(Effect.provide(layerVoice(world, 0.1)));
  });

  it.effect(
    "hangs up a read-aloud session after a quiet minute, though its mic hears noise",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const reader = yield* client("voice-f", "read");
        for (let second = 0; second < 65 && !reader.states().includes("asleep"); second++) {
          yield* reader.send(audio(true));
          yield* advance(1_000);
        }
        assert.include(reader.states(), "asleep");
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect("closes the connection of a voice session the endpoint ends on its own", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const user = yield* client("voice-g");
      const live = yield* linkAt(world, 0);
      yield* live.finish({ seconds: 12, reason: "expired" });
      yield* until("the session to sleep", () => user.states().includes("asleep"));
      yield* advance(1_000);
      assert.strictEqual(live.closes, 1);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect(
    "gives the voice Claude's result with its hand-off, and reads it word for word a second later when the voice has not started",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        world.replies.push({
          calls: [toolCall("option", { number: 1, readback: "Merging the fix." })],
        });
        yield* client("voice-h");
        const live = yield* linkAt(world, 0);
        yield* until("the card to be read", () => cardRead(live));
        yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
        yield* until("the result to go in", () => sentOf(live, "commentary").length > 0);
        const [given] = sentOf(live, "commentary");
        assert.strictEqual(given?.delegation_id, "del_1");

        yield* advance(700);
        assert.deepStrictEqual(sentOf(live, "result"), []);
        yield* advance(500);
        const [read] = sentOf(live, "result");
        assert.include(String(read?.content), String(given?.content));
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect("does not read the result word for word once the voice starts saying it itself", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      world.replies.push({
        calls: [toolCall("option", { number: 1, readback: "Merging the fix." })],
      });
      yield* client("voice-i");
      const live = yield* linkAt(world, 0);
      yield* until("the card to be read", () => cardRead(live));
      yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
      yield* until("the result to go in", () => sentOf(live, "commentary").length > 0);

      yield* live.push(OUTPUT_SILENCE);
      yield* live.push({ type: "session.output_transcript.delta", delta: " Merging the fix." });
      yield* advance(3_000);
      assert.deepStrictEqual(sentOf(live, "result"), []);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect(
    "shows the next card's first word after a spoken pick, though its transcript comes before its audio",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const lines = yield* Queue.unbounded<CeoStreamItem>();
        yield* Effect.gen(function* () {
          world.replies.push({
            calls: [toolCall("option", { number: 1, readback: "Merging the fix." })],
          });
          const user = yield* client("voice-n");
          const live = yield* linkAt(world, 0);
          yield* until("the card to be read", () => cardRead(live));
          yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
          yield* until("the result to go in", () => sentOf(live, "commentary").length > 0);
          yield* live.push(OUTPUT_SILENCE);
          yield* live.push({ type: "session.output_transcript.delta", delta: " Merging the fix." });
          for (let chunk = 0; chunk < 8; chunk += 1) yield* live.push(OUTPUT_SPEECH);
          // The picked card leaves the line; the endpoint streams silence until the next read.
          const billing = voiceCard({
            threadId: ThreadId.make("thread:billing"),
            title: "Run the billing migration",
          });
          yield* Queue.offer(lines, {
            kind: "line",
            line: {
              asOf: "2026-12-10T15:00:10.000Z",
              cards: [billing],
              toGo: 1,
              working: 0,
              pending: [],
              notes: [],
            },
          });
          for (let waited = 0; sentOf(live, "card").length < 2; waited += 100) {
            if (waited >= 10_000) return yield* Effect.die("the next card was never read");
            yield* live.push(OUTPUT_SILENCE);
            yield* advance(100);
          }

          // As from the endpoint: the read's first word is transcribed before its audio comes.
          const readAt = user.events().length;
          yield* live.push({ type: "session.output_transcript.delta", delta: " Run" });
          for (let chunk = 0; chunk < 3; chunk += 1) {
            yield* live.push(OUTPUT_SILENCE);
            yield* advance(100);
          }
          for (const delta of [" the", " billing"]) {
            yield* live.push(OUTPUT_SPEECH);
            yield* live.push({ type: "session.output_transcript.delta", delta });
            yield* live.push(OUTPUT_SPEECH);
          }
          yield* advance(200);

          const read = user.events().slice(readAt);
          const shown = read
            .flatMap((event) => (event.type === "transcript" ? [event.text] : []))
            .join("");
          assert.strictEqual(shown, " Run the billing");
          assert.isAtLeast(read.filter((event) => event.type === "audio").length, 4);
        }).pipe(Effect.provide(layerVoice(world, 20, lines)));
      });
    },
  );

  it.effect(
    "streams silence to the endpoint while the mic is muted, since a session without input audio never starts",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const reader = yield* client("voice-j", "read");
        const live = yield* linkAt(world, 0);
        // The muted mic hears something; none of it may reach the endpoint.
        yield* reader.send({ type: "audio", pcm: Buffer.alloc(4_800, 0x40).toString("base64") });
        yield* advance(2_000);

        const fed = live.sent.flatMap((event) =>
          event.type === "session.input_audio.append"
            ? [Buffer.from(String(event.audio), "base64")]
            : [],
        );
        const fedMs = pcmDurationMs(fed.reduce((sum, chunk) => sum + chunk.length, 0));
        assert.isAtLeast(fedMs, 1_800);
        assert.isAtMost(fedMs, 2_700);
        assert.isTrue(fed.every((chunk) => chunk.every((byte) => byte === 0)));
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "stops a card read when the user types a request, like talking over it, and reads the result at once",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        world.replies.push({
          calls: [toolCall("option", { number: 1, readback: "Merging the fix." })],
        });
        const user = yield* client("voice-k");
        const live = yield* linkAt(world, 0);
        yield* until("the card to be read", () => cardRead(live));
        yield* live.push(OUTPUT_SPEECH);
        yield* live.push(OUTPUT_SPEECH);
        yield* advance(100);
        yield* user.send({ type: "typed", text: "Go with option one." });
        yield* until("the client to drop the read", () =>
          user.events().some((event) => event.type === "audio.drop"),
        );
        assert.strictEqual(sentOf(live, "stop").length, 1);

        const heard = user.events().filter((event) => event.type === "audio").length;
        yield* live.push(OUTPUT_SPEECH);
        yield* until("the result to be read", () => sentOf(live, "result").length > 0);
        assert.strictEqual(user.events().filter((event) => event.type === "audio").length, heard);
        assert.deepStrictEqual(sentOf(live, "commentary"), []);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "refuses a spoken settle with CEO mode's reason, acting on nothing, while it can't read the card's question",
    () => {
      const world = makeWorld();
      const unread = voiceCard({ reason: "waiting", questionUnread: true });
      return Effect.gen(function* () {
        // Claude settles anyway, against what its card text says.
        world.replies.push({ calls: [toolCall("settle", { readback: "Settling it." })] });
        yield* client("voice-l");
        const live = yield* linkAt(world, 0);
        yield* until("the card to be read", () => cardRead(live));
        const read = String(sentOf(live, "card")[0]?.content);
        assert.include(read, `${CEO_QUESTION_UNREAD_REASON} Or say skip to move on.`);
        assert.notInclude(read, "Option one");

        yield* live.push({ type: "session.input_transcript.delta", delta: "Settle it." });
        yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
        const given = () =>
          [...sentOf(live, "commentary"), ...sentOf(live, "result")]
            .map((event) => String(event.content))
            .join("\n");
        yield* until("the refusal to reach the voice", () => given() !== "");
        yield* advance(2_000);

        assert.include(given(), `Nothing changed: ${CEO_QUESTION_UNREAD_REASON}`);
        assert.notInclude(given(), "Settling it.");
        assert.include(
          String(world.prompts[0]?.[0]?.content),
          "Open question: CEO mode cannot read it yet, so the card takes only skip",
        );
        assert.deepStrictEqual(world.acts, []);
      }).pipe(Effect.provide(layerVoice(world, 20, undefined, unread)));
    },
  );

  it.effect(
    "says what an option does outside the thread when reading the card and when confirming the pick, and tells Claude",
    () => {
      const world = makeWorld();
      const slack = voiceCard({ brief: { status: "ready", brief: voiceBrief(SLACK_OPTIONS) } });
      const posts = 'Posts "Release 1.4 is out" to #eng in Slack as you.';
      return Effect.gen(function* () {
        world.replies.push({
          calls: [toolCall("option", { number: 2, readback: "Posting the update." })],
        });
        yield* client("voice-m");
        const live = yield* linkAt(world, 0);
        yield* until("the card to be read", () => cardRead(live));
        assert.include(
          String(sentOf(live, "card")[0]?.content),
          `Option two: Post the update. ${posts}`,
        );

        yield* live.push({ type: "session.input_transcript.delta", delta: "Post the update." });
        yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
        yield* until("the result to go in", () => sentOf(live, "commentary").length > 0);

        assert.include(
          String(sentOf(live, "commentary")[0]?.content),
          `Posting the update. ${posts}`,
        );
        assert.include(
          String(world.prompts[0]?.[0]?.content),
          `2. Post the update (sends "Post the release note in #eng.", then settles the thread; outside the thread, in the user's name: ${posts})`,
        );
        assert.deepStrictEqual(
          world.acts.map((act) => act.action),
          [{ kind: "option", index: 1 }],
        );
      }).pipe(Effect.provide(layerVoice(world, 20, undefined, slack)));
    },
  );
});
