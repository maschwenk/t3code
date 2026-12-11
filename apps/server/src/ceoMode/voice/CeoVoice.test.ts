import {
  type CeoActInput,
  type CeoActResult,
  type CeoStreamItem,
  type CeoVoiceClientEvent,
  type CeoVoiceServerEvent,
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
import { voiceCard } from "./voiceTestCards.ts";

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
const layerVoice = (world: World, dailyCapUsd = 20, lines?: Queue.Queue<CeoStreamItem>) => {
  const line: CeoStreamItem = {
    kind: "line",
    line: {
      asOf: "2026-12-10T15:00:00.000Z",
      cards: [voiceCard()],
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

/** 100 ms of the voice's audio: speech loud enough to relay, or silence. */
const voicePcm = (loud: boolean) => {
  const bytes = Buffer.alloc(4_800);
  const amplitude = loud ? 3_000 : 0;
  for (let sample = 0; sample < 2_400; sample += 1) {
    bytes.writeInt16LE(sample % 2 === 0 ? amplitude : -amplitude, sample * 2);
  }
  return bytes.toString("base64");
};
const VOICE_SPEECH = voicePcm(true);
const VOICE_SILENCE = voicePcm(false);
/** The endpoint sends each word's transcript this many 100 ms chunks ahead of its audio. */
const TRANSCRIPT_LEAD = 3;

/**
 * The endpoint's voice saying `script` in real time from timeline position `at`: each word is
 * 300 ms of speech, "Snooz|ing" comes in two pieces, and a number is a pause in ms. Each piece
 * of the transcript goes out ahead of its audio with its place on the timeline; audio has none.
 */
const speak = (live: FakeLive, at: number, script: ReadonlyArray<string | number>) =>
  Effect.gen(function* () {
    const frames: Array<{ readonly loud: boolean; readonly word?: string }> = [];
    for (const part of script) {
      if (typeof part === "number") {
        for (let ms = 0; ms < part; ms += 100) frames.push({ loud: false });
        continue;
      }
      for (const word of part.split(" ")) {
        const [first = "", rest] = word.split("|");
        frames.push(
          { loud: true, word: ` ${first}` },
          rest === undefined ? { loud: true } : { loud: true, word: rest },
          { loud: true },
        );
      }
    }
    for (let index = -TRANSCRIPT_LEAD; index < frames.length; index += 1) {
      const ahead = frames[index + TRANSCRIPT_LEAD]?.word;
      if (ahead !== undefined) {
        yield* live.push({
          type: "session.output_transcript.delta",
          delta: ahead,
          start_ms: at + (index + TRANSCRIPT_LEAD) * 100,
        });
      }
      const frame = frames[index];
      if (frame !== undefined) {
        yield* live.push({
          type: "session.output_audio.delta",
          delta: frame.loud ? VOICE_SPEECH : VOICE_SILENCE,
        });
      }
      yield* advance(100);
    }
  });

/** A spoken pick through to Claude's result `readback` going to the voice to be read. */
const pickUntilRead = (world: World, voiceSessionId: string, readback: string) =>
  Effect.gen(function* () {
    world.replies.push({ calls: [toolCall("option", { number: 1, readback })] });
    const user = yield* client(voiceSessionId);
    const live = yield* linkAt(world, 0);
    yield* until("the card to be read", () => cardRead(live));
    yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
    yield* until("the result to go to the voice", () => sentOf(live, "result").length > 0);
    return { user, live };
  });

/** What reached the user of the voice: 100 ms chunks of its speech, and its words. */
const heard = (events: ReadonlyArray<CeoVoiceServerEvent>) => ({
  speech: events.filter((event) => event.type === "audio" && event.pcm === VOICE_SPEECH).length,
  words: events
    .flatMap((event) =>
      event.type === "transcript" && event.speaker === "assistant" ? [event.text] : [],
    )
    .join(""),
});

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
});

describe("CEO mode voice while Claude's result is read", () => {
  const MERGE = "Sending option one: merge the fix.";
  /** Chunks of speech in "Sending option one: merge the fix.", six words of three chunks each. */
  const MERGE_SPEECH = 18;
  /** The line once the pick is in: the next card waits to be read. */
  const NEXT_LINE: CeoStreamItem = {
    kind: "line",
    line: {
      asOf: "2026-12-10T15:00:10.000Z",
      cards: [
        voiceCard({
          threadId: ThreadId.make("thread:billing"),
          title: "Run the billing migration",
        }),
      ],
      toGo: 1,
      working: 0,
      pending: [],
      notes: [],
    },
  };

  it.effect("asks the voice to read Claude's result word for word as soon as it is in", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { live } = yield* pickUntilRead(world, "voice-h", MERGE);
      assert.deepStrictEqual(sentOf(live, "commentary"), []);
      assert.include(String(sentOf(live, "result")[0]?.content), MERGE);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect("drops the voice's guess before the result, though the guess pauses inside it", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(world, "voice-i", MERGE);
      yield* speak(live, 10_000, ["Which one?", 400, "Merged.", 400, MERGE, 1_000]);

      const { speech, words } = heard(user.events());
      assert.strictEqual(speech, MERGE_SPEECH);
      assert.notInclude(words, "Merged.");
      assert.include(words, MERGE);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect("relays the result when the voice runs straight into it from its guess", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(world, "voice-j", MERGE);
      yield* speak(live, 10_000, ["Which one?", 400, `Merged. ${MERGE}`, 1_000]);

      // A cut inside one stretch of speech keeps clear of the guess: the first word can lose its start.
      const { speech, words } = heard(user.events());
      assert.isAtLeast(speech, MERGE_SPEECH - 2);
      assert.isAtMost(speech, MERGE_SPEECH);
      assert.notInclude(words, "Merged.");
      assert.include(words, MERGE);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect("drops what the voice adds right after the result", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(world, "voice-k", MERGE);
      yield* speak(live, 10_000, [`${MERGE} Merged it.`, 1_000]);

      const { speech, words } = heard(user.events());
      assert.isAtLeast(speech, MERGE_SPEECH - 2);
      assert.isAtMost(speech, MERGE_SPEECH);
      assert.notInclude(words, "Merged it.");
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect(
    "lets no rewording that claims more than the result through, and asks for the result again",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-l", MERGE);
        yield* speak(live, 10_000, ["It's merged. Thread settled.", 1_200]);
        yield* until("the result to be asked for again", () => sentOf(live, "result").length > 1);
        assert.strictEqual(heard(user.events()).speech, 0);

        yield* speak(live, 20_000, [MERGE, 1_000]);
        const { speech, words } = heard(user.events());
        assert.strictEqual(speech, MERGE_SPEECH);
        assert.notInclude(words, "merged.");
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "relays a result whose time the voice says in words and whose words come in pieces, and none of the guess before it",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(
          world,
          "voice-m",
          "Snoozing until Monday at 9 AM.",
        );
        yield* speak(live, 10_000, [
          "Okay.",
          400,
          "Snoozed.",
          400,
          "Snooz|ing until Monday at nine a.m.",
          1_000,
        ]);

        const { speech, words } = heard(user.events());
        assert.strictEqual(speech, 6 * 3);
        assert.notInclude(words, "Snoozed.");
        assert.include(words, "Snoozing until Monday at nine a.m.");
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect("does not read the next card over a result the voice has just started", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const lines = yield* Queue.unbounded<CeoStreamItem>();
      yield* Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-n", MERGE);
        yield* Queue.offer(lines, NEXT_LINE);
        // The result's first word is transcribed during the pause, before its audio comes.
        yield* speak(live, 10_000, ["I will look at that one for you now.", 600, MERGE, 1_000]);
        yield* until("the next card to be read", () => sentOf(live, "card").length > 1);

        assert.include(heard(user.events()).words, MERGE);
        assert.notInclude(String(sentOf(live, "card")[1]?.content), MERGE);
      }).pipe(Effect.provide(layerVoice(world, 20, lines)));
    });
  });

  it.effect("relays a result whose transcript runs two of its words together", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(
        world,
        "voice-o",
        "Snoozing until Monday at 9 AM.",
      );
      // "9" comes without a space before it, so it joins "at" like the rest of a word would.
      yield* speak(live, 10_000, ["Snoozing until Monday at|9 AM.", 1_000]);

      const { speech, words } = heard(user.events());
      assert.strictEqual(speech, 5 * 3);
      assert.include(words, "Monday at9 AM.");
    }).pipe(Effect.provide(layerVoice(world)));
  });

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
});
