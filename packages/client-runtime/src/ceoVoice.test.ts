import { CeoModeError } from "@t3tools/contracts/ceoMode";
import {
  CeoVoiceError,
  type CeoVoiceClientEvent,
  type CeoVoiceConnectInput,
  type CeoVoiceSendInput,
  type CeoVoiceServerEvent,
} from "@t3tools/contracts/ceoVoice";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vite-plus/test";

import {
  appendCeoVoiceTranscript,
  type CeoVoiceSendOutcome,
  type CeoVoiceStreamEnd,
  type CeoVoiceTimers,
  createCeoVoiceSession,
} from "./ceoVoice.ts";
import { ceoVoiceStreamEnd } from "./ceoVoiceTransport.ts";
import { EnvironmentRpcUnavailableError } from "./rpc/client.ts";

function fakeTimers() {
  let now = 1_000_000;
  let nextId = 0;
  let pending: Array<{ readonly at: number; readonly id: number; readonly run: () => void }> = [];
  const timers: CeoVoiceTimers = {
    now: () => now,
    after: (ms, run) => {
      const id = nextId++;
      pending.push({ at: now + ms, id, run });
      return () => {
        pending = pending.filter((entry) => entry.id !== id);
      };
    },
  };
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const next = [...pending].sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (next === undefined || next.at > until) break;
      pending = pending.filter((entry) => entry.id !== next.id);
      now = next.at;
      next.run();
    }
    now = until;
  };
  return { timers, advance, pendingTimers: () => pending.length };
}

interface Connection {
  readonly input: CeoVoiceConnectInput;
  readonly emit: (event: CeoVoiceServerEvent) => void;
  readonly end: (end: CeoVoiceStreamEnd) => void;
  closed: boolean;
}

function harness(mode: "talk" | "read" = "talk") {
  const clock = fakeTimers();
  const connections: Array<Connection> = [];
  const sends: Array<{
    readonly input: CeoVoiceSendInput;
    readonly answer: (outcome: CeoVoiceSendOutcome) => Promise<void>;
  }> = [];
  const played: Array<string> = [];
  const audio = { clears: 0, cue: [] as Array<boolean> };
  let ids = 0;
  const session = createCeoVoiceSession({
    mode,
    source: "mobile",
    makeSessionId: () => `voice-${++ids}`,
    timers: clock.timers,
    audio: {
      play: (pcm) => played.push(pcm),
      clear: () => {
        audio.clears += 1;
      },
      setWorkingCue: (on) => audio.cue.push(on),
    },
    transport: {
      connect: (input, handlers) => {
        const connection: Connection = {
          input,
          emit: handlers.onEvent,
          end: handlers.onEnd,
          closed: false,
        };
        connections.push(connection);
        return () => {
          connection.closed = true;
        };
      },
      send: (input) =>
        new Promise((resolve) => {
          sends.push({
            input,
            answer: async (outcome) => {
              resolve(outcome);
              // Lets the session's `then` run before the test goes on.
              await Promise.resolve();
              await Promise.resolve();
            },
          });
        }),
    },
  });
  const state = (
    next: "connecting" | "live" | "asleep" | "capped",
    muted = mode === "read",
    note: string | null = null,
  ) => connections.at(-1)!.emit({ type: "state", state: next, muted, note });
  /** One 40 ms mic chunk; loud chunks are speech by the server's rule. */
  const mic = (loud: boolean, label = loud ? "speech" : "quiet") =>
    session.micAudio({ pcm: label, durationMs: 40, level: loud ? 2_000 : 30 });
  const talk = (ms: number) => {
    for (let at = 0; at < ms; at += 40) {
      mic(true);
      clock.advance(40);
    }
  };
  const silence = (ms: number) => {
    for (let at = 0; at < ms; at += 40) {
      mic(false);
      clock.advance(40);
    }
  };
  const sentEvents = () => sends.flatMap((send) => send.input.events);
  const answerAll = async () => {
    for (let index = 0; index < sends.length; index++) await sends[index]!.answer("sent");
  };
  return {
    session,
    clock,
    connections,
    sends,
    played,
    audio,
    state,
    mic,
    talk,
    silence,
    sentEvents,
    answerAll,
  };
}

const types = (events: ReadonlyArray<CeoVoiceClientEvent>) => events.map((event) => event.type);

describe("createCeoVoiceSession: sending", () => {
  it("sends nothing before the first state event, then the held mic audio and taps in order", () => {
    const h = harness();
    expect(h.connections[0]!.input).toEqual({
      voiceSessionId: "voice-1",
      mode: "talk",
      source: "mobile",
    });
    h.mic(false, "a");
    h.mic(false, "b");
    h.session.wake();
    expect(h.sends).toHaveLength(0);
    h.state("connecting");
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]!.input.seq).toBe(0);
    expect(h.sends[0]!.input.voiceSessionId).toBe("voice-1");
    expect(h.sends[0]!.input.events).toEqual([
      { type: "audio", pcm: "a" },
      { type: "audio", pcm: "b" },
      { type: "wake" },
    ]);
  });

  it("holds at most 800 ms of mic audio before the session is set up", () => {
    const h = harness();
    for (let chunk = 0; chunk < 50; chunk++) h.mic(false, `chunk-${chunk}`);
    h.state("connecting");
    const audio = h.sentEvents();
    expect(audio).toHaveLength(20);
    expect(audio[0]).toEqual({ type: "audio", pcm: "chunk-30" });
  });

  it("keeps four sends in flight and batches the backlog 32 events at a time, in seq order", async () => {
    const h = harness();
    h.state("live");
    for (let chunk = 0; chunk < 100; chunk++) h.mic(false, `chunk-${chunk}`);
    expect(h.sends.map((send) => send.input.events.length)).toEqual([1, 1, 1, 1]);
    await h.sends[0]!.answer("sent");
    await h.sends[1]!.answer("sent");
    expect(h.sends.map((send) => send.input.events.length)).toEqual([1, 1, 1, 1, 32, 32]);
    await h.answerAll();
    await h.answerAll();
    expect(h.sends.map((send) => send.input.seq)).toEqual(h.sends.map((_, index) => index));
    expect(h.sentEvents().map((event) => (event.type === "audio" ? event.pcm : ""))).toEqual(
      Array.from({ length: 100 }, (_, chunk) => `chunk-${chunk}`),
    );
    expect(Math.max(...h.sends.map((send) => send.input.events.length))).toBeLessThanOrEqual(32);
  });

  it("stops sending once the server says it no longer holds the session", async () => {
    const h = harness();
    h.state("live");
    h.mic(false);
    await h.sends[0]!.answer("unknown_session");
    h.mic(false);
    h.session.wake();
    expect(h.sends).toHaveLength(1);
  });
});

describe("createCeoVoiceSession: what comes down", () => {
  it("plays audio in order and drops the queue on audio.drop", () => {
    const h = harness();
    h.state("live");
    h.connections[0]!.emit({ type: "audio", pcm: "one" });
    h.connections[0]!.emit({ type: "audio", pcm: "two" });
    h.connections[0]!.emit({ type: "audio.drop" });
    expect(h.played).toEqual(["one", "two"]);
    expect(h.audio.clears).toBe(1);
  });

  it("appends transcript fragments to the bubble with the same turn number", () => {
    const h = harness();
    const emit = h.connections[0]!.emit;
    emit({ type: "transcript", turn: 0, speaker: "assistant", via: "voice", text: "The login " });
    emit({
      type: "transcript",
      turn: 0,
      speaker: "assistant",
      via: "voice",
      text: "loop is fixed.",
    });
    emit({ type: "transcript", turn: 1, speaker: "user", via: "voice", text: "Merge it." });
    emit({ type: "transcript", turn: 2, speaker: "user", via: "typed", text: "and snooze" });
    expect(h.session.getView().bubbles).toEqual([
      { turn: 0, speaker: "assistant", via: "voice", text: "The login loop is fixed." },
      { turn: 1, speaker: "user", via: "voice", text: "Merge it." },
      { turn: 2, speaker: "user", via: "typed", text: "and snooze" },
    ]);
  });

  it("starts a new bubble for a reconnected stream's first turn, which the server numbers 0 again", () => {
    const h = harness();
    h.state("live");
    const assistant = (text: string) =>
      ({ type: "transcript", turn: 0, speaker: "assistant", via: "voice", text }) as const;
    h.connections[0]!.emit(assistant("Fix the login loop. "));
    h.connections[0]!.emit({
      type: "transcript",
      turn: 1,
      speaker: "user",
      via: "voice",
      text: "Skip it.",
    });
    h.connections[0]!.end({ kind: "failed", reason: "lost", message: "dropped" });
    h.clock.advance(1_000);
    h.state("live");
    h.connections[1]!.emit(assistant("Next: the flaky checkout test."));
    expect(h.session.getView().bubbles).toEqual([
      { turn: 0, speaker: "assistant", via: "voice", text: "Fix the login loop. " },
      { turn: 1, speaker: "user", via: "voice", text: "Skip it." },
      { turn: 2, speaker: "assistant", via: "voice", text: "Next: the flaky checkout test." },
    ]);
  });

  it("keeps the last 12 bubbles", () => {
    let bubbles = appendCeoVoiceTranscript([], {
      turn: 0,
      speaker: "user",
      via: "voice",
      text: "0",
    });
    for (let turn = 1; turn < 20; turn++) {
      bubbles = appendCeoVoiceTranscript(bubbles, {
        turn,
        speaker: "user",
        via: "voice",
        text: String(turn),
      });
    }
    expect(bubbles.map((bubble) => bubble.text)).toEqual(
      Array.from({ length: 12 }, (_, index) => String(index + 8)),
    );
  });

  it("follows the card the voice is on, and none", () => {
    const h = harness();
    const threadId = ThreadId.make("thread-login");
    h.connections[0]!.emit({ type: "card", threadId, briefKey: "brief-1" });
    expect(h.session.getView().card).toEqual({ threadId, briefKey: "brief-1" });
    h.connections[0]!.emit({ type: "card", threadId: null, briefKey: null });
    expect(h.session.getView().card).toBeNull();
  });

  it("keeps a pending action's undo window on this device's clock when the server's clock is off", () => {
    const h = harness();
    const threadId = ThreadId.make("thread-login");
    const nowMs = h.clock.timers.now();
    const action = (commitsAtMs: number) =>
      h.connections[0]!.emit({
        type: "action",
        threadId,
        title: "Fix the login redirect loop",
        outcome: "pending",
        summary: "Sending option one: merge the pull request.",
        actionId: "action-1",
        commitsAt: DateTime.formatIso(DateTime.makeUnsafe(commitsAtMs)),
      });
    action(nowMs + 4_800);
    action(nowMs + 3_600_000);
    action(nowMs - 60_000);
    expect(h.session.getView().actions.map((entry) => entry.undoUntilMs)).toEqual([
      nowMs + 4_800,
      nowMs + 5_000,
      nowMs + 5_000,
    ]);
    h.connections[0]!.emit({
      type: "action",
      threadId,
      title: "Fix the login redirect loop",
      outcome: "stale",
      summary: "The thread moved on; nothing changed.",
      actionId: null,
      commitsAt: null,
    });
    expect(h.session.getView().actions.at(-1)).toMatchObject({
      outcome: "stale",
      actionId: null,
      undoUntilMs: null,
    });
  });
});

describe("createCeoVoiceSession: playback reports", () => {
  it("reports true when playing starts and every 5 s, and false 250 ms after the queue runs dry", async () => {
    const h = harness();
    h.state("live");
    h.session.playbackChanged(true);
    h.clock.advance(5_000);
    await h.answerAll();
    // A gap between chunks shorter than 250 ms is not the end.
    h.session.playbackChanged(false);
    h.clock.advance(100);
    h.session.playbackChanged(true);
    h.clock.advance(1_000);
    h.session.playbackChanged(false);
    h.clock.advance(249);
    expect(h.session.getView().playing).toBe(true);
    h.clock.advance(1);
    await h.answerAll();
    expect(h.sentEvents().filter((event) => event.type === "playback")).toEqual([
      { type: "playback", playing: true },
      { type: "playback", playing: true },
      { type: "playback", playing: false },
    ]);
    expect(h.session.getView().playing).toBe(false);
    h.clock.advance(20_000);
    expect(h.sentEvents().filter((event) => event.type === "playback")).toHaveLength(3);
  });

  it("stops reporting playback the moment the user talks over the voice, then reports the next answer", async () => {
    const h = harness();
    h.state("live");
    h.connections[0]!.emit({ type: "audio", pcm: "long answer" });
    h.session.playbackChanged(true);
    // The drop lands just before a heartbeat, inside the 250 ms a drained queue waits.
    h.clock.advance(4_900);
    h.connections[0]!.emit({ type: "audio.drop" });
    h.session.playbackChanged(false);
    expect(h.session.getView().playing).toBe(false);
    h.clock.advance(10_000);
    await h.answerAll();
    expect(h.sentEvents().filter((event) => event.type === "playback")).toEqual([
      { type: "playback", playing: true },
    ]);
    h.connections[0]!.emit({ type: "audio", pcm: "next answer" });
    h.session.playbackChanged(true);
    await h.answerAll();
    expect(h.sentEvents().filter((event) => event.type === "playback")).toEqual([
      { type: "playback", playing: true },
      { type: "playback", playing: true },
    ]);
  });
});

describe("createCeoVoiceSession: the working cue", () => {
  it("starts 0.9 s after the user stops talking once the voice heard words, and stops at the answer", () => {
    const h = harness();
    h.state("live");
    h.talk(400);
    h.connections[0]!.emit({
      type: "transcript",
      turn: 0,
      speaker: "user",
      via: "voice",
      text: "Go with option one.",
    });
    // Speech ends with the chunk that makes 700 ms of quiet, 40 ms before `silence` returns.
    h.silence(720);
    expect(h.session.getView().userSpeaking).toBe(false);
    h.clock.advance(840);
    expect(h.session.getView().working).toBe(false);
    h.clock.advance(20);
    expect(h.session.getView().working).toBe(true);
    h.connections[0]!.emit({ type: "audio", pcm: "answer" });
    expect(h.session.getView().working).toBe(false);
    expect(h.audio.cue).toEqual([true, false]);
  });

  it("shows a request still in progress after muting, without beeping until it finishes", () => {
    const h = harness();
    h.state("live");
    const working = (value: boolean) =>
      h.connections[0]!.emit({
        type: "state",
        state: "live",
        muted: true,
        note: null,
        working: value,
      });
    h.session.mute();
    working(true);
    h.clock.advance(15000);
    expect(h.session.getView().working).toBe(true);
    expect(h.audio.cue).toEqual([]);
    working(false);
    expect(h.session.getView().working).toBe(false);
  });

  it("never starts for noise the voice heard no words in", () => {
    const h = harness();
    h.state("live");
    h.talk(200);
    h.silence(720);
    h.clock.advance(5_000);
    expect(h.audio.cue).toEqual([]);
  });

  it("gives up after 12 s without an answer", () => {
    const h = harness();
    h.state("live");
    h.session.typed("Merge it and snooze until Monday");
    h.clock.advance(900);
    expect(h.session.getView().working).toBe(true);
    h.clock.advance(11_100);
    expect(h.session.getView().working).toBe(false);
    expect(h.audio.cue).toEqual([true, false]);
  });

  it("marks mic audio that heard the cue as not speech, so its echo is never a new request", async () => {
    const h = harness();
    h.state("live");
    h.session.typed("Merge it");
    h.clock.advance(900);
    expect(h.session.getView().working).toBe(true);
    // The cue's echo, loud enough to pass for talking by level alone.
    for (let chunk = 0; chunk < 4; chunk++) {
      h.session.micAudio({ pcm: `echo-${chunk}`, durationMs: 40, level: 2_000, heardCue: true });
      h.clock.advance(40);
    }
    expect(h.session.getView().working).toBe(true);
    expect(h.session.getView().userSpeaking).toBe(false);
    await h.answerAll();
    await h.answerAll();
    const echoes = h.sentEvents().filter((event) => event.type === "audio");
    expect(echoes).toHaveLength(4);
    expect(echoes.every((event) => event.type === "audio" && event.speech === false)).toBe(true);
    // Talking past the cue is still heard.
    h.talk(120);
    expect(h.session.getView().working).toBe(false);
  });

  it("forgets a spoken request when its stream drops, so the next stream starts without the working sound", () => {
    const h = harness();
    h.state("live");
    h.talk(400);
    h.connections[0]!.emit({
      type: "transcript",
      turn: 0,
      speaker: "user",
      via: "voice",
      text: "Skip this one.",
    });
    h.silence(720);
    h.connections[0]!.end({ kind: "failed", reason: "lost", message: "dropped" });
    h.clock.advance(1_000);
    h.state("live");
    h.clock.advance(5_000);
    expect(h.audio.cue).toEqual([]);
    expect(h.session.getView().working).toBe(false);
  });

  it("starts no wait for an answer to typing once the session has ended", () => {
    const h = harness();
    h.state("live");
    h.connections[0]!.end({ kind: "closed" });
    const sent = h.sends.length;
    h.session.typed("Settle it");
    expect(h.clock.pendingTimers()).toBe(0);
    h.clock.advance(5_000);
    expect(h.audio.cue).toEqual([]);
    expect(h.sends).toHaveLength(sent);
  });

  it("stops when the user starts talking again, and waits while the session reconnects", () => {
    const h = harness();
    h.state("asleep");
    h.session.typed("Skip this one");
    h.clock.advance(2_000);
    expect(h.session.getView().working).toBe(false);
    h.state("live");
    expect(h.session.getView().working).toBe(true);
    h.talk(120);
    expect(h.session.getView().working).toBe(false);
  });
});

describe("createCeoVoiceSession: asleep, muted and interrupted", () => {
  it("asleep, sends mic audio only from 800 ms before the user starts talking", async () => {
    const h = harness();
    h.state("asleep");
    for (let chunk = 0; chunk < 100; chunk++) h.mic(false, `quiet-${chunk}`);
    expect(h.sends).toHaveLength(0);
    h.mic(true, "loud-0");
    h.mic(true, "loud-1");
    await h.answerAll();
    await h.answerAll();
    // Speech starts on the second loud chunk (60 ms above the level); 800 ms go up with it.
    const sent = h.sentEvents().map((event) => (event.type === "audio" ? event.pcm : event.type));
    expect(sent[0]).toBe("quiet-82");
    expect(sent.slice(-2)).toEqual(["loud-0", "loud-1"]);
    expect(sent).toHaveLength(20);
    // Reconnecting and live, it sends everything, silence included.
    h.state("connecting");
    h.mic(false, "after");
    expect(h.sentEvents().at(-1)).toEqual({ type: "audio", pcm: "after" });
  });

  it("read-aloud starts muted, sends no mic audio, and unmute goes up before the next audio", () => {
    const h = harness("read");
    expect(h.connections[0]!.input.mode).toBe("read");
    h.state("live");
    h.mic(true, "ignored");
    expect(h.sends).toHaveLength(0);
    h.session.unmute();
    h.mic(true, "heard");
    expect(types(h.sentEvents())).toEqual(["unmute", "audio"]);
    h.session.mute();
    h.mic(true, "ignored-again");
    expect(types(h.sentEvents())).toEqual(["unmute", "audio", "mute"]);
  });

  it("drops the mic audio held while asleep when the user mutes, so none of it goes up later", async () => {
    const h = harness();
    h.state("asleep");
    for (let chunk = 0; chunk < 10; chunk++) h.mic(false, `before-mute-${chunk}`);
    h.session.mute();
    h.session.unmute();
    h.mic(true, "loud-0");
    h.mic(true, "loud-1");
    await h.answerAll();
    await h.answerAll();
    const audio = h.sentEvents().flatMap((event) => (event.type === "audio" ? [event.pcm] : []));
    expect(audio).toEqual(["loud-0", "loud-1"]);
  });

  it("sends no mic audio while the platform is interrupted", () => {
    const h = harness();
    h.state("live");
    h.session.audioInterrupted(true);
    h.mic(true);
    expect(h.session.getView().micOn).toBe(false);
    h.session.audioInterrupted(false);
    h.mic(false, "back");
    expect(h.sentEvents()).toEqual([{ type: "audio", pcm: "back" }]);
  });
});

describe("createCeoVoiceSession: ending", () => {
  it("falls back to text mode when capped, and does not reconnect", () => {
    const h = harness();
    h.state("live");
    h.state("capped", false, "Voice stopped for today: it reached the $20 daily cap.");
    h.connections[0]!.end({ kind: "closed" });
    h.clock.advance(60_000);
    expect(h.connections).toHaveLength(1);
    expect(h.session.getView()).toMatchObject({
      phase: "capped",
      textFallback: true,
      note: "Voice stopped for today: it reached the $20 daily cap.",
    });
  });

  it("falls back to text mode when voice is not set up on the machine", () => {
    const h = harness();
    h.connections[0]!.end({
      kind: "failed",
      reason: "not_configured",
      message: "CTO mode voice needs a realtime voice endpoint and key.",
    });
    h.clock.advance(60_000);
    expect(h.connections).toHaveLength(1);
    expect(h.session.getView()).toMatchObject({
      phase: "ended",
      textFallback: true,
      failure: { reason: "not_configured" },
    });
  });

  it("reconnects a dropped stream with a fresh session id, keeping a typed request", () => {
    const h = harness();
    h.state("live");
    h.connections[0]!.end({ kind: "failed", reason: "lost", message: "dropped" });
    h.session.typed("Settle it");
    expect(h.session.getView()).toMatchObject({ phase: "starting", reconnecting: true });
    h.clock.advance(999);
    expect(h.connections).toHaveLength(1);
    h.clock.advance(1);
    expect(h.connections).toHaveLength(2);
    expect(h.connections[1]!.input.voiceSessionId).toBe("voice-2");
    h.state("connecting");
    expect(h.sends.at(-1)!.input).toMatchObject({
      voiceSessionId: "voice-2",
      seq: 0,
      events: [{ type: "typed", text: "Settle it" }],
    });
  });

  it("stops a dropped stream's audio and playback reports, so none reach the next stream", async () => {
    const h = harness();
    h.state("live");
    h.connections[0]!.emit({ type: "audio", pcm: "old answer" });
    h.session.playbackChanged(true);
    await h.answerAll();
    h.connections[0]!.end({ kind: "failed", reason: "lost", message: "dropped" });
    expect(h.audio.clears).toBe(1);
    expect(h.session.getView().playing).toBe(false);
    h.clock.advance(1_000);
    h.state("connecting");
    h.clock.advance(20_000);
    await h.answerAll();
    const toNewStream = h.sends
      .filter((send) => send.input.voiceSessionId === "voice-2")
      .flatMap((send) => send.input.events);
    expect(toNewStream.filter((event) => event.type === "playback")).toEqual([]);
  });

  it("gives up after four failed reconnects", () => {
    const h = harness();
    for (let attempt = 0; attempt < 5; attempt++) {
      h.connections.at(-1)!.end({ kind: "failed", reason: "unavailable", message: "down" });
      h.clock.advance(10_000);
    }
    expect(h.connections).toHaveLength(5);
    expect(h.session.getView()).toMatchObject({
      phase: "ended",
      textFallback: false,
      failure: { reason: "unavailable" },
    });
  });

  it("close() closes the stream, stops playback and the cue, and sends nothing more", () => {
    const h = harness();
    h.state("live");
    h.session.typed("Snooze it");
    h.clock.advance(1_000);
    expect(h.session.getView().working).toBe(true);
    const sent = h.sends.length;
    h.session.close();
    h.mic(true);
    h.session.wake();
    h.clock.advance(60_000);
    expect(h.connections[0]!.closed).toBe(true);
    expect(h.audio.cue.at(-1)).toBe(false);
    expect(h.audio.clears).toBe(1);
    expect(h.sends).toHaveLength(sent);
    expect(h.session.getView().phase).toBe("ended");
  });
});

describe("ceoVoiceStreamEnd", () => {
  it("names why the server ended the stream", () => {
    expect(ceoVoiceStreamEnd(Exit.void)).toEqual({ kind: "closed" });
    expect(ceoVoiceStreamEnd(Exit.fail(new CeoVoiceError({ reason: "capped" })))).toMatchObject({
      kind: "failed",
      reason: "capped",
    });
    expect(ceoVoiceStreamEnd(Exit.fail(new CeoModeError({ reason: "disabled" })))).toMatchObject({
      kind: "failed",
      reason: "disabled",
    });
    const notConnected = new EnvironmentRpcUnavailableError({
      environmentId: "environment-1",
      message: "Office Mac is not connected.",
    });
    expect(ceoVoiceStreamEnd(Exit.fail(notConnected))).toEqual({
      kind: "failed",
      reason: "lost",
      message: "Office Mac is not connected.",
    });
  });
});
