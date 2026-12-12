import { CeoVoiceError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";

import { upstreamWebSocketConstructor } from "../../device/DeviceHubProxy.ts";
import { type LiveServerEvent, parseLiveEvent } from "./voiceProtocol.ts";

const OPEN_TIMEOUT = "15 seconds";
/** How long a close waits for the endpoint's final usage before dropping the connection. */
const CLOSE_WAIT = "2500 millis";

/** How a live session ended: billed seconds when the endpoint reported them, and why. */
export interface LiveEnd {
  readonly seconds: number | null;
  readonly reason: string;
}

/** One open realtime voice session. */
export interface LiveLink {
  readonly sessionId: string;
  /** Sends one client event; on a closed link it is dropped. */
  readonly send: (event: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
  /** Asks the endpoint to close, waits briefly for its final usage, then drops the connection. */
  readonly close: Effect.Effect<void>;
  /** Resolves once the session ended, however it ended. */
  readonly ended: Effect.Effect<LiveEnd>;
}

export interface LiveOpenInput {
  readonly url: string;
  readonly apiKey: string;
  /** The `session` of `session.start`. */
  readonly session: Readonly<Record<string, unknown>>;
  /** Every event after `session.started`, in order. */
  readonly onEvent: (event: LiveServerEvent) => Effect.Effect<void>;
}

/** Opens realtime voice sessions; a test replaces it with an in-memory endpoint. */
export class LiveVoiceTransport extends Context.Service<
  LiveVoiceTransport,
  { readonly open: (input: LiveOpenInput) => Effect.Effect<LiveLink, CeoVoiceError> }
>()("t3/ceoMode/voice/LiveVoiceLink/LiveVoiceTransport") {}

const decoder = new TextDecoder();
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const frameText = (frame: Uint8Array | string) =>
  typeof frame === "string" ? frame : decoder.decode(frame);

const isVoiceError = Schema.is(CeoVoiceError);
const unavailable = (detail: string) => new CeoVoiceError({ reason: "unavailable", detail });

const open: LiveVoiceTransport["Service"]["open"] = Effect.fn("LiveVoiceTransport.open")(
  function* (input) {
    const scope = yield* Scope.make();
    // Until the link is handed back, a failure or an interrupt anywhere closes its connection.
    return yield* openIn(scope, input).pipe(
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void))),
    );
  },
);

const openIn = Effect.fn("LiveVoiceTransport.openIn")(function* (
  scope: Scope.Closeable,
  input: LiveOpenInput,
) {
  const ended = yield* Deferred.make<LiveEnd>();
  let eventCount = 0;
  const nextId = (prefix: string) => `${prefix}_${++eventCount}`;

  const connected = yield* Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(input.url, {
      openTimeout: "10 seconds",
      headers: { Authorization: `Bearer ${input.apiKey}` },
    });
    const writer = yield* socket.writer;
    const reader = yield* socket.reader;
    yield* writer.write(
      yield* encodeJson({
        type: "session.start",
        event_id: nextId("start"),
        session: input.session,
      }).pipe(Effect.mapError(() => unavailable("The session settings could not be encoded."))),
    );
    // Everything before `session.started` is about the start; an error there fails the open.
    for (;;) {
      const frames = yield* reader.pull;
      for (const [index, frame] of frames.entries()) {
        const event = parseLiveEvent(frameText(frame));
        if (event?.type === "error") return yield* unavailable(event.error.message);
        if (event?.type === "session.started") {
          return { writer, reader, sessionId: event.session.id, rest: frames.slice(index + 1) };
        }
      }
    }
  }).pipe(
    Scope.provide(scope),
    Effect.provide(upstreamWebSocketConstructor),
    Effect.timeoutOrElse({
      duration: OPEN_TIMEOUT,
      orElse: () => Effect.fail(unavailable("It did not start a session in time.")),
    }),
    Effect.mapError((error) => (isVoiceError(error) ? error : unavailable(String(error.message)))),
  );

  let seconds: number | null = null;
  let reason = "connection_lost";
  const deliver = (frame: Uint8Array | string) => {
    const event = parseLiveEvent(frameText(frame));
    if (event === null) return Effect.void;
    if (event.type === "session.closed") {
      seconds = event.usage?.seconds ?? null;
      reason = event.reason;
    }
    return input
      .onEvent(event)
      .pipe(
        Effect.andThen(
          event.type === "session.closed"
            ? Deferred.succeed(ended, { seconds, reason })
            : Effect.void,
        ),
      );
  };
  yield* Effect.gen(function* () {
    yield* Effect.forEach(connected.rest, deliver, { discard: true });
    for (;;) {
      const frames = yield* connected.reader.pull;
      yield* Effect.forEach(frames, deliver, { discard: true });
    }
  }).pipe(
    Effect.ignoreCause,
    Effect.ensuring(Effect.suspend(() => Deferred.succeed(ended, { seconds, reason }))),
    Effect.forkIn(scope),
  );

  const send: LiveLink["send"] = (event) =>
    encodeJson(event).pipe(
      Effect.flatMap((text) => connected.writer.write(text)),
      Effect.ignore,
    );

  return {
    sessionId: connected.sessionId,
    send,
    close: send({ type: "session.close", event_id: nextId("close") }).pipe(
      Effect.andThen(Deferred.await(ended).pipe(Effect.timeoutOption(CLOSE_WAIT))),
      Effect.ensuring(Scope.close(scope, Exit.void)),
      Effect.asVoid,
    ),
    ended: Deferred.await(ended),
  } satisfies LiveLink;
});

export const layer = Layer.succeed(LiveVoiceTransport, LiveVoiceTransport.of({ open }));
