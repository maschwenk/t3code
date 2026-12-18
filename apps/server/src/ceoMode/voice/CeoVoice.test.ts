import {
  type CeoActInput,
  type CeoActResult,
  type CeoAnyCard,
  type CeoFactoryActInput,
  type CeoStreamItem,
  isCeoFactoryCard,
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
import { SLACK_OPTIONS, voiceBrief, voiceCard, voiceFactoryCard } from "./voiceTestCards.ts";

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
  readonly factoryActs: Array<CeoFactoryActInput>;
  readonly results: Map<string, CeoActResult>;
}

const makeWorld = (): World => ({
  links: [],
  replies: [],
  prompts: [],
  acts: [],
  factoryActs: [],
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
  card: CeoAnyCard = voiceCard(),
) => {
  const line: CeoStreamItem = {
    kind: "line",
    line: {
      asOf: "2026-12-10T15:00:00.000Z",
      cards: isCeoFactoryCard(card) ? [] : [card],
      ...(isCeoFactoryCard(card) ? { factory: [card] } : {}),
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
    // Like CTO mode itself, a repeated action id gets its first answer back instead of acting.
    act: (input) =>
      Effect.sync(() => {
        world.acts.push(input);
        const known = world.results.get(input.clientActionId);
        if (known !== undefined) return known;
        const result: CeoActResult =
          input.action.kind === "skip" || input.action.kind === "refresh"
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
    factoryAct: (input) =>
      Effect.sync(() => {
        world.factoryActs.push(input);
        return input.action.kind === "skip"
          ? { outcome: "done" }
          : {
              outcome: "pending",
              actionId: `ceo-${input.clientActionId}`,
              commitsAt: "2026-12-10T15:00:05.000Z",
              summary: input.action.kind === "option" ? input.action.key : input.action.text,
            };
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

/** Each loud 100 ms chunk of the voice's audio carries the id of the word it belongs to. */
const LOUD = 3_000;
const spokenWords: Array<{ readonly word: string; readonly chunks: number }> = [];

/** 100 ms of the voice's audio: speech of word `id`, as loud as any other word's, or silence. */
const voicePcm = (id: number | null) => {
  const bytes = Buffer.alloc(4_800);
  if (id !== null) {
    for (let sample = 0; sample < 2_400; sample += 1) {
      bytes.writeInt16LE(sample % 2 === 0 ? LOUD : -LOUD, sample * 2);
    }
    bytes.writeInt16LE(LOUD + 1 + id, 0);
  }
  return bytes.toString("base64");
};

/**
 * What the voice says: words, a pause in ms, `{ timeline }` moving the transcript's timeline on
 * with no pause in the audio, as the endpoint does inside speech, or `{ stall }` ms in which
 * nothing arrives, what was sent before it having come first.
 */
type Script = ReadonlyArray<
  string | number | { readonly timeline: number } | { readonly stall: number }
>;

interface SpeakOptions {
  /** How far each word's transcript runs ahead of its audio; negative when it lags behind. */
  readonly leadMs?: number;
  /** Spaces end each word in the transcript instead of starting it. */
  readonly trailingSpaces?: boolean;
  /** The transcript has no timeline, like an endpoint that never sends one. */
  readonly untimed?: boolean;
}

/**
 * The endpoint's voice saying `script` in real time from timeline position `at`. A word takes 200
 * to 400 ms by its length, "Snooz|ing" comes in two pieces, and "~" is 100 ms of noise. Each piece
 * of the transcript goes out ahead of its audio with its word's span on the timeline in 200 ms
 * steps, as the endpoint sends it; audio carries no timestamps.
 */
const speak = (live: FakeLive, at: number, script: Script, options: SpeakOptions = {}) =>
  Effect.gen(function* () {
    const lead = Math.round((options.leadMs ?? 300) / 100);
    const frames: Array<number | null> = [];
    const stalls = new Map<number, number>();
    const pieces: Array<{
      readonly frame: number;
      readonly text: string;
      readonly start: number;
      readonly end: number;
    }> = [];
    let shift = 0;
    for (const part of script) {
      if (typeof part === "number") {
        for (let ms = 0; ms < part; ms += 100) frames.push(null);
        continue;
      }
      if (typeof part !== "string") {
        if ("stall" in part)
          stalls.set(frames.length, (stalls.get(frames.length) ?? 0) + part.stall);
        else shift += part.timeline;
        continue;
      }
      for (const word of part.split(" ")) {
        const parts = word.split("|");
        const whole = parts.join("");
        // Punctuation the transcript sends on its own has no sound.
        const chunks = /^[.,!?;:]+$/.test(whole)
          ? 0
          : whole === "~"
            ? 1
            : whole.length <= 3
              ? 2
              : whole.length <= 6
                ? 3
                : 4;
        const id = spokenWords.push({ word: whole, chunks }) - 1;
        const first = frames.length;
        for (let chunk = 0; chunk < chunks; chunk += 1) frames.push(id);
        if (whole === "~") continue;
        const start = at + shift + Math.floor(first / 2) * 200;
        const end = at + shift + Math.ceil((first + chunks) / 2) * 200;
        for (const [index, text] of parts.entries()) {
          const spaced = options.trailingSpaces
            ? index === parts.length - 1
              ? `${text} `
              : text
            : index === 0
              ? ` ${text}`
              : text;
          pieces.push({ frame: first + index, text: spaced, start, end });
        }
      }
    }
    for (let step = -Math.max(lead, 0); step < frames.length + Math.max(-lead, 0); step += 1) {
      const stall = stalls.get(step);
      if (stall !== undefined) yield* advance(stall);
      for (const piece of pieces) {
        if (piece.frame - lead !== step) continue;
        yield* live.push(
          options.untimed
            ? { type: "session.output_transcript.delta", delta: piece.text }
            : {
                type: "session.output_transcript.delta",
                delta: piece.text,
                start_ms: piece.start,
                end_ms: piece.end,
              },
        );
      }
      const frame = frames[step];
      if (frame !== undefined) {
        yield* live.push({ type: "session.output_audio.delta", delta: voicePcm(frame) });
      }
      yield* advance(100);
    }
  });

// Skip is immediate. It lets the word-for-word audio tests supply arbitrary scripts without
// letting the model make up an acknowledgement for a pending send.
const pickUntilRead = (world: World, voiceSessionId: string, readback: string) =>
  Effect.gen(function* () {
    world.replies.push({ calls: [toolCall("skip", { readback })] });
    const user = yield* client(voiceSessionId);
    const live = yield* linkAt(world, 0);
    yield* until("the card to be read", () => cardRead(live));
    yield* live.push({ type: "session.delegation.created", delegation: { id: "del_1" } });
    yield* until("the result to go to the voice", () => sentOf(live, "result").length > 0);
    return { user, live };
  });

/**
 * What reached the user of the voice: the words whose audio was relayed, in order; whether each
 * of them was relayed in full; and the words shown.
 */
const heard = (events: ReadonlyArray<CeoVoiceServerEvent>) => {
  const ids: Array<number> = [];
  const counts = new Map<number, number>();
  for (const event of events) {
    if (event.type !== "audio") continue;
    const id = Buffer.from(event.pcm, "base64").readInt16LE(0) - LOUD - 1;
    if (spokenWords[id] === undefined) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
    if (ids.at(-1) !== id) ids.push(id);
  }
  return {
    words: ids.map((id) => spokenWords[id]?.word).join(" "),
    whole: ids.every((id) => counts.get(id) === spokenWords[id]?.chunks),
    text: events
      .flatMap((event) =>
        event.type === "transcript" && event.speaker === "assistant" ? [event.text] : [],
      )
      .join(""),
  };
};

/** 100 ms of the voice's speech from the endpoint. */
const OUTPUT_SPEECH: LiveServerEvent = {
  type: "session.output_audio.delta",
  delta: Buffer.alloc(4_800, 0x40).toString("base64"),
};

describe("CTO mode voice session", () => {
  it.effect("answers a factory card's option through the factory, never as a thread action", () => {
    const world = makeWorld();
    const card = voiceFactoryCard();
    return Effect.gen(function* () {
      world.replies.push({ calls: [toolCall("option", { number: 1 })] });
      const user = yield* client("voice-factory");
      yield* user.send({ type: "typed", text: "Merge it." });
      yield* until("the factory answer", () => world.factoryActs.length > 0);
      assert.deepStrictEqual(
        world.factoryActs.map(({ askId, cardKey, action }) => ({ askId, cardKey, action })),
        [{ askId: card.askId, cardKey: card.cardKey, action: { kind: "option", key: "merge" } }],
      );
      assert.deepStrictEqual(world.acts, []);
      const shown = user.events().find((event) => event.type === "card");
      assert.deepStrictEqual(shown, {
        type: "card",
        threadId: card.leadThreadId,
        briefKey: card.cardKey,
        askId: card.askId,
      });
      yield* until("the action event", () =>
        user.events().some((event) => event.type === "action"),
      );
      const action = user.events().find((event) => event.type === "action");
      assert.strictEqual(action?.type === "action" ? action.askId : undefined, card.askId);
      // The card's own text, not a thread's messages, is what Claude was given.
      const prompt = JSON.stringify(world.prompts[0]);
      assert.include(prompt, "Agent factory card (not a thread).");
      assert.include(prompt, "1. Merge (The lead merges the pull request");
    }).pipe(Effect.provide(layerVoice(world, 20, undefined, card)));
  });

  it.effect("snoozes the visible card before voice has a quiet moment to read it", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      world.replies.push({ calls: [toolCall("snooze", { readback: "Snoozing until 8 AM." })] });
      const user = yield* client("voice-early");
      const live = yield* linkAt(world, 0);
      yield* user.send(audio(true));
      yield* advance(500);
      assert.isFalse(cardRead(live));
      yield* live.push({
        type: "session.input_transcript.delta",
        delta: "Let's snooze it till 8 AM.",
      });
      yield* user.send(audio(false));
      yield* live.push({ type: "session.delegation.created", delegation: { id: "del_early" } });
      yield* until("a response", () => sentOf(live, "result").length > 0);
      assert.deepStrictEqual(
        world.acts.map(({ threadId, briefKey, action }) => ({ threadId, briefKey, action })),
        [
          {
            threadId: voiceCard().threadId,
            briefKey: voiceCard().briefKey,
            action: { kind: "snooze" },
          },
        ],
      );
      assert.isFalse(cardRead(live));
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect("keeps a spoken pick through mic noise and mute without deciding it again", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      world.replies.push({
        calls: [toolCall("option", { number: 3, readback: "Closing it." })],
        gate,
      });
      const user = yield* client("voice-noise");
      const live = yield* linkAt(world, 0);
      yield* until("the card", () => cardRead(live));
      yield* live.push({ type: "session.input_transcript.delta", delta: "Let's do option three." });
      yield* live.push({ type: "session.delegation.created", delegation: { id: "del_noise" } });
      yield* until("the pick", () => world.prompts.length === 1);
      yield* user.send(audio(true), audio(false), audio(true), { type: "mute" });
      yield* advance(200);
      yield* Deferred.succeed(gate, undefined);
      yield* advance(500);
      assert.deepStrictEqual(world.acts, []);
      yield* advance(4500);
      assert.strictEqual(world.prompts.length, 1);
      assert.deepStrictEqual(
        world.acts.map((a) => a.action),
        [{ kind: "option", index: 2 }],
      );
      assert.deepStrictEqual(
        user.events().flatMap((e) => (e.type === "state" && e.muted ? [e.working] : [])),
        [true, false],
      );
    }).pipe(Effect.provide(layerVoice(world)));
  });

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

describe("CTO mode voice while Claude's result is read", () => {
  const MERGE = "Sending option one: merge the fix.";
  const SNOOZE = "Snoozing until Monday at 9 AM.";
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

  it.effect(
    "keeps the visible target through a reorder and reads it once after an early typed question",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const lines = yield* Queue.unbounded<CeoStreamItem>();
        yield* Effect.gen(function* () {
          world.replies.push({ calls: [], text: "It is green." });
          const user = yield* client("voice-typed-early", "read");
          const live = yield* linkAt(world, 0);
          yield* user.send({ type: "playback", playing: true });
          yield* Queue.offer(lines, {
            kind: "line",
            line: { ...NEXT_LINE.line, cards: [...NEXT_LINE.line.cards, voiceCard()], toGo: 2 },
          });
          yield* advance(500);
          assert.isFalse(cardRead(live));
          yield* user.send({ type: "typed", text: "Is this ready?" });
          yield* until("a typed response", () => sentOf(live, "result").length > 0);
          assert.include(String(world.prompts[0]?.[0]?.content), voiceCard().title);
          yield* user.send({ type: "playback", playing: false });
          yield* until("the card read", () => cardRead(live), 20000);
          assert.strictEqual(sentOf(live, "card").length, 1);
          assert.include(String(sentOf(live, "card")[0]?.content), voiceCard().title);
        }).pipe(Effect.provide(layerVoice(world, 20, lines)));
      });
    },
  );

  it.effect("never applies an early spoken pick to the next card when the line moves", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const lines = yield* Queue.unbounded<CeoStreamItem>();
      yield* Effect.gen(function* () {
        world.replies.push({ calls: [toolCall("option", { number: 1, readback: "Merging." })] });
        const user = yield* client("voice-moved");
        const live = yield* linkAt(world, 0);
        yield* user.send(audio(true));
        yield* live.push({ type: "session.input_transcript.delta", delta: "Option one." });
        yield* advance(300);
        yield* user.send(audio(false));
        yield* Queue.offer(lines, NEXT_LINE);
        yield* advance(300);
        yield* user.send(audio(true), audio(false));
        yield* live.push({ type: "session.delegation.created", delegation: { id: "del_move" } });
        yield* until("the refusal", () => sentOf(live, "result").length > 0);
        assert.include(String(sentOf(live, "result")[0]?.content), "card moved");
        assert.deepStrictEqual(world.acts, []);
      }).pipe(Effect.provide(layerVoice(world, 20, lines)));
    });
  });

  /** Claude's result goes to the voice, which then says `script`: what of it reached the user. */
  const resultHeard = (
    world: World,
    voiceSessionId: string,
    result: string,
    script: Script,
    options?: SpeakOptions,
  ) =>
    Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(world, voiceSessionId, result);
      yield* speak(live, 10_000, script, options);
      return heard(user.events());
    });

  it.effect(
    "acknowledges a spoken recheck in the transcript without claiming a thread message",
    () => {
      const world = makeWorld();
      const what = "Are the checks still passing?";
      world.replies.push({ calls: [toolCall("refresh", { what })] });
      return Effect.gen(function* () {
        const user = yield* client("voice-check");
        const live = yield* linkAt(world, 0);
        yield* until("the card", () => cardRead(live));
        yield* live.push({ type: "session.input_transcript.delta", delta: what });
        yield* live.push({ type: "session.delegation.created", delegation: { id: "del_check" } });
        yield* until("the recheck acknowledgement", () =>
          heard(user.events()).text.includes("Checking now"),
        );
        assert.deepStrictEqual(
          world.acts.map((act) => act.action),
          [{ kind: "refresh", question: what }],
        );
        assert.isFalse(user.events().some((event) => event.type === "action"));
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect.each(["stale", "sent"] as const)(
    "waits for the last pick’s exact %s receipt before reading the result",
    (kind) => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const lines = yield* Queue.unbounded<CeoStreamItem>();
        yield* Effect.gen(function* () {
          world.replies.push({
            calls: [toolCall("option", { number: 1, readback: "Done, I merged it." })],
          });
          const user = yield* client("voice-pick");
          const live = yield* linkAt(world, 0);
          yield* until("the card to be read", () => cardRead(live));
          yield* live.push({ type: "session.delegation.created", delegation: { id: "del_pick" } });
          yield* until("the pending event", () =>
            user.events().some((event) => event.type === "action"),
          );
          const action = user.events().find((event) => event.type === "action");
          if (!action?.actionId || !action.commitsAt) throw new Error("expected a pending pick");
          const pending = { ...action, actionId: action.actionId, commitsAt: action.commitsAt };
          const at = action.commitsAt;
          const line = { asOf: at, cards: [], toGo: 0, working: 0, pending: [pending], notes: [] };
          const ack = "Sending option one: Merge it.";
          yield* until("the acknowledgement", () => sentOf(live, "result").length > 0);
          assert.include(String(sentOf(live, "result")[0]?.content), ack);
          yield* Queue.offer(lines, { kind: "line", line });
          yield* speak(live, 10_000, [ack, 1_000]);
          yield* advance(2_000);
          assert.strictEqual(sentOf(live, "result").length, 1);
          const receipt = {
            ...pending,
            id: "note",
            at,
            kind,
            text: kind === "sent" ? "Merge it" : "Nothing changed because the thread moved on.",
          };
          yield* Queue.offer(lines, {
            kind: "line",
            line: {
              ...line,
              pending: [],
              notes: [
                receipt,
                { ...receipt, id: "different", kind: "sent", actionId: "another-pick" },
              ],
            },
          });
          yield* until("the final status", () => sentOf(live, "result").length > 1);
          const summary = String(sentOf(live, "result")[1]?.content);
          if (kind === "stale") {
            assert.include(summary, "thread moved on");
            assert.notInclude(summary, "1 sent");
          } else assert.include(summary, "1 sent");
        }).pipe(Effect.provide(layerVoice(world, 20, lines)));
      });
    },
  );

  it.effect("shows an answer once even if the voice never plays its words", () => {
    const world = makeWorld();
    const text = "Both checks passed.";
    world.replies.push({ calls: [], text });
    return Effect.gen(function* () {
      const user = yield* client("voice-text-result");
      const live = yield* linkAt(world, 0);
      yield* until("the first card", () => cardRead(live));
      yield* user.send({ type: "typed", text: "What did the checks say?" });
      yield* until("the assistant's answer", () => heard(user.events()).text === text);
      assert.strictEqual(heard(user.events()).words, "");
      yield* live.finish({ seconds: 12, reason: "expired" });
      yield* until("voice to sleep", () => user.states().includes("asleep"));
      yield* user.send({ type: "wake" });
      yield* until("the voice to reconnect", () => world.links.length > 1);
      const next = yield* linkAt(world, 1);
      yield* until("the answer to be replayed", () => sentOf(next, "result").length > 0);
      yield* speak(next, 0, [text, 1000]);
      assert.strictEqual(heard(user.events()).words, text);
      assert.strictEqual(heard(user.events()).text, text);
      assert.deepStrictEqual(world.acts, []);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect("asks the voice to read Claude's result word for word as soon as it is in", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { live } = yield* pickUntilRead(world, "voice-h", MERGE);
      assert.deepStrictEqual(sentOf(live, "commentary"), []);
      assert.include(String(sentOf(live, "result")[0]?.content), MERGE);
      // Told at the hand-off to stop guessing: after a guess it often skips the read.
      assert.strictEqual(sentOf(live, "wait").length, 1);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  const PLAYS: ReadonlyArray<{
    readonly when: string;
    readonly result: string;
    readonly script: Script;
    readonly options?: SpeakOptions;
    readonly hears: string;
  }> = [
    {
      when: "once the voice said all of it, and none of the guess before or the words after",
      result: MERGE,
      script: ["Which one?", 400, "Merged.", 800, MERGE, 800, "Merged it.", 1_000],
      hears: MERGE,
    },
    {
      when: "said in two sentences with a pause between",
      result: "Sending option one: merge the fix. Settle was not done.",
      script: ["Sending option one: merge the fix.", 400, "Settle was not done.", 1_000],
      hears: "Sending option one: merge the fix. Settle was not done.",
    },
    {
      when: "whose words come in pieces and whose time the voice says in words",
      result: SNOOZE,
      script: ["Okay.", 400, "Snoozed.", 800, "Snooz|ing until Monday at nine a.m.", 1_000],
      hears: "Snoozing until Monday at nine a.m.",
    },
    {
      when: "whose times, numbers and contractions the voice says another way",
      result: "That's 23 threads and PR #192, due at 8:00 AM.",
      script: ["That is twenty-three threads and PR number 192, due at 8 a.|m.", 1_000],
      hears: "That is twenty-three threads and PR number 192, due at 8 a.m.",
    },
    {
      when: "whose transcript runs two of its words together",
      result: SNOOZE,
      script: ["Snoozing until Monday at|9 AM.", 1_000],
      hears: "Snoozing until Monday at9 AM.",
    },
    {
      when: "whose transcript puts spaces after words instead of before",
      result: MERGE,
      script: [MERGE, 1_000],
      options: { trailingSpaces: true },
      hears: MERGE,
    },
    {
      when: "whose transcript comes with its audio",
      result: MERGE,
      script: ["Merged.", 600, MERGE, 1_000],
      options: { leadMs: 0 },
      hears: MERGE,
    },
    {
      when: "whose transcript comes after its audio",
      result: MERGE,
      script: ["Merged.", 800, MERGE, 1_000],
      options: { leadMs: -200 },
      hears: MERGE,
    },
    {
      when: "after noise with no words, long before it and between the guess and it",
      result: MERGE,
      script: ["~", 2_000, "Merged.", 400, "~", 1_000, MERGE, 1_000],
      hears: MERGE,
    },
    {
      when: "whose numbers the voice says in more than one word",
      result: "That's 23 threads and 100 cards in PR #192.",
      script: ["That is twenty three threads and one hundred cards in PR # 192.", 1_000],
      hears: "That is twenty three threads and one hundred cards in PR # 192.",
    },
    {
      when: "whose minus sign the transcript sends apart from its number",
      result: "The balance is -5 dollars.",
      script: ["The balance is -|5 dollars.", 1_000],
      hears: "The balance is -5 dollars.",
    },
    {
      when: "said twice in a row, once",
      result: MERGE,
      script: [MERGE, 800, MERGE, 1_000],
      hears: MERGE,
    },
    {
      when: "after a real pause, and none of what comes after a stall past it",
      result: MERGE,
      script: [MERGE, 800, { stall: 1_000 }, "Merged!", 1_000],
      hears: MERGE,
    },
    {
      when: "whose closing punctuation the transcript sends late and on its own",
      result: MERGE,
      script: ["Sending option one: merge the fix", 400, ".", 1_000],
      hears: "Sending option one: merge the fix",
    },
    {
      when: "whose ids the voice says without their hyphens",
      result: "Sending option one: merge PR-192.",
      script: ["Sending option one: merge PR 192.", 1_000],
      hears: "Sending option one: merge PR 192.",
    },
    {
      when: "that starts with a number whose # the transcript sends apart",
      result: "#192 is merged.",
      script: ["# 192 is merged.", 1_000],
      hears: "# 192 is merged.",
    },
  ];
  it.effect.each(PLAYS)("plays a result $when", ({ result, script, options, hears }) => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { words, whole, text } = yield* resultHeard(world, "voice-i", result, script, options);
      assert.strictEqual(words, hears);
      assert.isTrue(whole);
      assert.strictEqual(text.trim(), hears);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  const PLAYS_NOTHING: ReadonlyArray<{
    readonly when: string;
    readonly result: string;
    readonly script: Script;
    readonly options?: SpeakOptions;
  }> = [
    {
      when: "runs into the result from its guess without a pause",
      result: MERGE,
      script: [`Merged. ${MERGE}`, 1_000],
    },
    {
      when: "runs on from the result into words of its own",
      result: MERGE,
      script: [`${MERGE} Merged it.`, 1_000],
    },
    {
      when: "runs on into a word whose transcript comes only with its audio",
      result: MERGE,
      script: [`${MERGE} Done!`, 1_000],
      options: { leadMs: 0 },
    },
    {
      when: "leaves out the result's negation",
      result: "The PR is not the issue.",
      script: ["The PR is the issue.", 1_000],
    },
    {
      when: "trades the result's caveat for a claim of its own",
      result: "Sending option one: merge the fix. Settle was not done.",
      script: [MERGE, 400, "Settled.", 1_000],
    },
    {
      when: "says the result's words in another order",
      result: MERGE,
      script: ["Merge the fix: sending option one.", 1_000],
    },
    {
      when: "flips the sign of the result's number",
      result: "The balance is -5 dollars.",
      script: ["The balance is 5 dollars.", 1_000],
    },
    {
      when: "fuses a word of its own onto the result's last",
      result: SNOOZE,
      script: ["Snoozing until Monday at 9 AM—done.", 1_000],
    },
    {
      when: "fuses a negation onto the result's first word",
      result: MERGE,
      script: ["Not-sending option one: merge the fix.", 1_000],
    },
    {
      when: "talks on too soon after the result to tell its next word from it",
      result: MERGE,
      script: [MERGE, 400, "Merged it.", 1_000],
    },
    {
      // Each saying's first or next word may be in the other's audio.
      when: "says the result twice with too short a pause to tell the two apart",
      result: MERGE,
      script: [MERGE, 400, MERGE, 1_000],
    },
    {
      when: "says a minus sign the transcript sends apart from the result's number",
      result: "The balance is 5 dollars.",
      script: ["The balance is -|5 dollars.", 1_000],
    },
    {
      when: "says a minus sign set a space apart from the result's number",
      result: "The balance is 5 dollars.",
      script: ["The balance is - 5 dollars.", 1_000],
    },
    {
      when: "says a word of its own in the result's audio, past a break in the timeline",
      result: MERGE,
      script: ["Okay.", 300, { timeline: -200 }, "Merged.", { timeline: 200 }, MERGE, 1_000],
    },
    {
      when: "says a word of its own before the result, the stream stalling between its words and its audio",
      result: MERGE,
      script: ["Okay.", 300, { stall: 1_100 }, "Merged.", { timeline: 200 }, MERGE, 1_000],
    },
    {
      when: "runs on from the result after a stall, with no pause in its audio",
      result: MERGE,
      script: [MERGE, { stall: 1_000 }, "Merged!", 1_000],
    },
  ];
  it.effect.each(PLAYS_NOTHING)(
    "plays nothing when the voice $when",
    ({ result, script, options }) => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { words, text } = yield* resultHeard(world, "voice-j", result, script, options);
        assert.strictEqual(words, "");
        assert.strictEqual(text, "");
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "lets no rewording that claims more than the result through, and asks for the result again",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-l", MERGE);
        yield* speak(live, 10_000, ["It's merged. Thread settled.", 1_200]);
        yield* until("the result to be asked for again", () => sentOf(live, "result").length > 1);
        assert.strictEqual(heard(user.events()).words, "");

        yield* speak(live, 20_000, [MERGE, 1_000]);
        const { words, whole, text } = heard(user.events());
        assert.strictEqual(words, MERGE);
        assert.isTrue(whole);
        assert.notInclude(text, "merged.");
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "asks for a result again after the voice fused a word onto it, and plays the retry",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-m", SNOOZE);
        yield* speak(live, 10_000, ["Snoozing until Monday at 9 AM—done.", 1_200]);
        yield* until("the result to be asked for again", () => sentOf(live, "result").length > 1);
        assert.strictEqual(heard(user.events()).words, "");

        yield* speak(live, 20_000, [SNOOZE, 1_000]);
        assert.strictEqual(heard(user.events()).words, SNOOZE);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect("plays a result whose words lie on the timeline far from the guess before it", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(world, "voice-n", MERGE);
      // The endpoint's timeline ran ahead of its audio between the two replies.
      yield* speak(live, 10_000, ["Merged.", 800]);
      yield* speak(live, 12_800, [MERGE, 1_000]);
      const { words, whole } = heard(user.events());
      assert.strictEqual(words, MERGE);
      assert.isTrue(whole);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect("reads the next card only once the result being checked has played", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const lines = yield* Queue.unbounded<CeoStreamItem>();
      yield* Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-o", MERGE);
        yield* Queue.offer(lines, NEXT_LINE);
        // The result's first word is transcribed during the pause, before its audio comes.
        yield* speak(live, 10_000, ["I will look at that one for you now.", 800, MERGE]);
        assert.strictEqual(sentOf(live, "card").length, 1);
        assert.isTrue(
          user
            .events()
            .some((event) => event.type === "card" && event.threadId === "thread:billing"),
        );
        yield* speak(live, 20_000, [1_000]);
        yield* until("the next card to be read", () => sentOf(live, "card").length > 1);
        assert.strictEqual(heard(user.events()).words, MERGE);
        assert.notInclude(String(sentOf(live, "card")[1]?.content), MERGE);
      }).pipe(Effect.provide(layerVoice(world, 20, lines)));
    });
  });

  it.effect("cuts all the voice still says when the user talks over a result being checked", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(world, "voice-p", MERGE);
      yield* speak(live, 10_000, ["It's merged."]);
      // The user starts to talk, or a noise sounds like it, and the voice goes on regardless.
      yield* user.send(audio(true), audio(true), audio(true));
      yield* user.send(audio(false));
      yield* speak(live, 11_000, [200, "Thread settled.", 500, "All done here.", 1_000]);

      assert.isTrue(user.events().some((event) => event.type === "audio.drop"));
      const { words, text } = heard(user.events());
      assert.strictEqual(words, "");
      assert.strictEqual(text, "");
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect(
    "cuts what the voice adds after a result when the user talks over it, pauses and all, then plays its reply",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-t", MERGE);
        yield* speak(live, 10_000, [MERGE, 800]);
        // Said once, the voice goes on with claims of its own, and the user talks over the first.
        yield* speak(live, 12_000, ["I also merged"]);
        yield* user.send(audio(true), audio(true), audio(true), audio(false));
        yield* speak(live, 13_000, ["PR 193.", 300, "All done.", 1_000]);
        yield* speak(live, 16_000, ["What next?", 1_000]);

        const { words, text } = heard(user.events());
        assert.strictEqual(words, `${MERGE} What next?`);
        assert.strictEqual(text.trim(), `${MERGE} What next?`);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "gives up on a result never said word for word and lets nothing the voice says instead through, a pause or the user notwithstanding",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-u", MERGE);
        yield* speak(live, 10_000, ["It's merged.", 1_200]);
        yield* until("the result to be asked for again", () => sentOf(live, "result").length > 1);
        // Past the 10 s a result waits for, the voice has still not said it.
        yield* advance(7_000);
        yield* speak(live, 30_000, ["I merged it."]);
        yield* user.send(audio(true), audio(true), audio(true), audio(false));
        yield* speak(live, 31_000, [200, "Thread settled.", 400, "All done.", 1_000]);
        yield* speak(live, 35_000, ["What next?", 1_000]);

        const { words, text } = heard(user.events());
        assert.strictEqual(words, "What next?");
        assert.strictEqual(text.trim(), "What next?");
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "stops the voice when the user types over what it adds after a result, like talking over it",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-x", MERGE);
        world.replies.push({ calls: [toolCall("skip", { readback: "Skipping it." })] });
        yield* speak(live, 10_000, [MERGE, 800]);
        // Said once, the voice goes on with claims of its own, held back, and the user types.
        yield* speak(live, 12_000, ["I also merged PR 193."]);
        yield* user.send({ type: "typed", text: "Skip this one." });
        yield* until("the voice to be told to stop", () => sentOf(live, "stop").length > 0);
        yield* speak(live, 13_000, [200, "All done.", 600]);
        yield* until(
          "the typed request's result to go in",
          () => sentOf(live, "result").length > 1,
        );
        yield* speak(live, 16_000, ["Skipping it.", 1_000]);

        assert.isTrue(user.events().some((event) => event.type === "audio.drop"));
        const { words, whole } = heard(user.events());
        assert.strictEqual(words, `${MERGE} Skipping it.`);
        assert.isTrue(whole);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "reads the next card only once what the user cut off is quiet, and plays the card's read from its first word",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const lines = yield* Queue.unbounded<CeoStreamItem>();
        yield* Effect.gen(function* () {
          const { user, live } = yield* pickUntilRead(world, "voice-v", MERGE);
          yield* speak(live, 10_000, ["It's merged."]);
          yield* user.send(audio(true), audio(true), audio(true), audio(false));
          yield* Queue.offer(lines, NEXT_LINE);
          // The cut answer goes on past the reply window, with a pause long enough for a card
          // between answers but not to end a cut, then the silence the endpoint streams after it.
          yield* speak(live, 11_000, [
            "Thread settled, and I also merged the other one.",
            300,
            "All of it is done.",
            500,
            "Nothing else.",
            1_200,
          ]);
          yield* until("the next card to be read", () => sentOf(live, "card").length > 1);
          // The card's first words come well before their audio.
          yield* speak(live, 18_000, ["Run the billing migration?", 1_000], { leadMs: 600 });

          const { words, text } = heard(user.events());
          assert.strictEqual(words, "Run the billing migration?");
          assert.strictEqual(text.trim(), "Run the billing migration?");
        }).pipe(Effect.provide(layerVoice(world, 20, lines)));
      });
    },
  );

  it.effect(
    "reads the next card once the voice's stream stops during a cut, and drops the rest of a stalled answer until it falls silent",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const lines = yield* Queue.unbounded<CeoStreamItem>();
        yield* Effect.gen(function* () {
          const { user, live } = yield* pickUntilRead(world, "voice-gone", MERGE);
          yield* speak(live, 10_000, ["It's merged."]);
          yield* user.send(audio(true), audio(true), audio(true), audio(false));
          yield* Queue.offer(lines, NEXT_LINE);
          // The cut answer goes on, then nothing comes at all, not even silence.
          yield* speak(live, 11_000, ["Thread settled."]);
          yield* until("the next card to be read", () => sentOf(live, "card").length > 1);
          // The stream had only stalled: the rest of the cut answer comes, then the card's read.
          yield* speak(live, 15_000, [
            "And I merged the other one.",
            400,
            "Run the billing migration?",
            1_000,
          ]);

          const { words, text } = heard(user.events());
          assert.strictEqual(words, "Run the billing migration?");
          assert.strictEqual(text.trim(), "Run the billing migration?");
        }).pipe(Effect.provide(layerVoice(world, 20, lines)));
      });
    },
  );

  it.effect("asks for the result again when the voice's stream stops after something else", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { live } = yield* pickUntilRead(world, "voice-gone-ask", MERGE);
      // Not even silence follows its guess, so its audio never shows it quiet.
      yield* speak(live, 10_000, ["It's merged."]);
      yield* until("the result to be asked for again", () => sentOf(live, "result").length > 1);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect("stops the voice when the user types over an answer they cut off by talking", () => {
    const world = makeWorld();
    return Effect.gen(function* () {
      const { user, live } = yield* pickUntilRead(world, "voice-typed-cut", MERGE);
      world.replies.push({ calls: [toolCall("skip", { readback: "Skipping it." })] });
      yield* speak(live, 10_000, ["It's merged."]);
      yield* user.send(audio(true), audio(true), audio(true), audio(false));
      // The cut answer goes on, long past the user's words, and the user types while it does.
      yield* speak(live, 11_000, ["Thread settled, and I also merged the other one."]);
      yield* user.send({ type: "typed", text: "Skip this one." });
      yield* until("the voice to be told to stop", () => sentOf(live, "stop").length > 0);
      yield* speak(live, 15_000, [200, "All done.", 600]);
      yield* until("the typed request's result to go in", () => sentOf(live, "result").length > 1);
      yield* speak(live, 18_000, ["Skipping it.", 1_000]);

      const { words, whole } = heard(user.events());
      assert.strictEqual(words, "Skipping it.");
      assert.isTrue(whole);
    }).pipe(Effect.provide(layerVoice(world)));
  });

  it.effect(
    "plays the voice's reply to the user who talks over it, once the hold after a result ran out",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-hold-cap", MERGE);
        yield* speak(live, 10_000, [MERGE, 800]);
        // What the voice adds after the result is held, until the hold runs out with it quiet.
        yield* speak(live, 12_000, [26_000]);
        yield* speak(live, 40_000, ["Anything else?"]);
        yield* user.send(audio(true), audio(true), audio(true), audio(false));
        yield* speak(live, 41_000, [300, "Sure.", 1_000]);

        const { words } = heard(user.events());
        assert.strictEqual(words, `${MERGE} Anything else? Sure.`);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "tells the voice how to act at a hand-off once a session, since it keeps what it is told",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-w", MERGE);
        yield* live.push({ type: "session.delegation.created", delegation: { id: "del_2" } });
        yield* advance(200);
        assert.strictEqual(sentOf(live, "wait").length, 1);

        yield* live.finish({ seconds: 12, reason: "expired" });
        yield* until("the session to sleep", () => user.states().includes("asleep"));
        yield* user.send({ type: "wake" });
        yield* until("a new session", () => world.links.length > 1);
        const next = yield* linkAt(world, 1);
        yield* next.push({ type: "session.delegation.created", delegation: { id: "del_3" } });
        yield* advance(200);
        assert.strictEqual(sentOf(next, "wait").length, 1);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "holds the voice's words over a result being checked when the user types a request, until its result",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-q", MERGE);
        world.replies.push({ calls: [toolCall("skip", { readback: "Skipping it." })] });
        yield* speak(live, 10_000, ["It's merged."]);
        yield* user.send({ type: "typed", text: "Skip this one." });
        yield* until("the voice to be told to stop", () => sentOf(live, "stop").length > 0);
        yield* speak(live, 11_000, [200, "Thread settled.", 600]);
        yield* until(
          "the typed request's result to go in",
          () => sentOf(live, "result").length > 1,
        );
        yield* speak(live, 14_000, ["Skipping it.", 1_000]);

        const { words, whole } = heard(user.events());
        assert.strictEqual(words, "Skipping it.");
        assert.isTrue(whole);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "reads a result again on the next session when the endpoint drops the one it was checked on",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-r", MERGE);
        yield* speak(live, 10_000, ["It's merged.", 400]);
        yield* live.finish({ seconds: 12, reason: "expired" });
        yield* until("the session to sleep", () => user.states().includes("asleep"));
        yield* user.send({ type: "wake" });
        yield* until("a new session", () => world.links.length > 1);
        const next = yield* linkAt(world, 1);
        yield* until("the result to be read on it", () => sentOf(next, "result").length > 0);
        yield* speak(next, 0, [MERGE, 1_000]);

        const { words, whole } = heard(user.events());
        assert.strictEqual(words, MERGE);
        assert.isTrue(whole);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "cuts the voice's guess until it pauses when its transcript has no timeline, then relays it as before",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const { user, live } = yield* pickUntilRead(world, "voice-s", MERGE);
        yield* speak(live, 0, ["It's merged.", 300, "Thread settled.", 1_500, MERGE, 1_000], {
          untimed: true,
        });

        const { words, whole } = heard(user.events());
        assert.strictEqual(words, MERGE);
        assert.isTrue(whole);
      }).pipe(Effect.provide(layerVoice(world)));
    },
  );

  it.effect(
    "shows the next card's first word after a spoken pick, though its transcript comes before its audio",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        const lines = yield* Queue.unbounded<CeoStreamItem>();
        yield* Effect.gen(function* () {
          const { user, live } = yield* pickUntilRead(world, "voice-next-word", MERGE);
          yield* speak(live, 10_000, [MERGE, 800]);
          // The picked card leaves the line; the endpoint streams silence until the next read.
          yield* Queue.offer(lines, NEXT_LINE);
          for (let waited = 0; sentOf(live, "card").length < 2; waited += 100) {
            if (waited >= 10_000) return yield* Effect.die("the next card was never read");
            yield* live.push({ type: "session.output_audio.delta", delta: voicePcm(null) });
            yield* advance(100);
          }

          // As from the endpoint: the read's first word is transcribed before its audio comes.
          const readAt = user.events().length;
          yield* speak(live, 20_000, ["Run the billing migration?", 1_000], { leadMs: 600 });

          const read = user.events().slice(readAt);
          const { words, text } = heard(read);
          assert.strictEqual(text, " Run the billing migration?");
          assert.strictEqual(words, "Run the billing migration?");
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
    "refuses a spoken settle with CTO mode's reason, acting on nothing, while it can't read the card's question",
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
          "Open question: CTO mode cannot read it yet, so the card takes only skip",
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
        const given = () =>
          [...sentOf(live, "commentary"), ...sentOf(live, "result")]
            .map((event) => String(event.content))
            .join("\n");
        yield* until("the result to go in", () => given() !== "");

        assert.include(given(), `Sending option two: Post the update. ${posts}`);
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
