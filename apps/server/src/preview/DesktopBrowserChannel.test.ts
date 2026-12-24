import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as DesktopBrowserChannel from "./DesktopBrowserChannel.ts";

/** Runs `test` against a channel whose desktop events are the lines `send` writes. */
const withChannel = <A>(
  test: (
    channel: DesktopBrowserChannel.DesktopBrowserChannel["Service"],
    send: (event: object) => Effect.Effect<unknown>,
  ) => Effect.Effect<A>,
) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    const send = (event: object) =>
      Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(event)}\n`));
    return yield* DesktopBrowserChannel.DesktopBrowserChannel.pipe(
      Effect.flatMap((channel) => test(channel, send)),
      Effect.provideServiceEffect(
        DesktopBrowserChannel.DesktopBrowserChannel,
        DesktopBrowserChannel.makeFromInput(Stream.fromQueue(input), () => Effect.void),
      ),
    );
  });

it.effect("protects unknown desktop visibility until an explicit hidden report arrives", () =>
  withChannel((channel, send) =>
    Effect.gen(function* () {
      const key = { threadId: "thread-1", tabId: "tab-1" };

      expect(channel.isShown(key)).toBe(true);
      yield* send({ type: "attached", ...key });
      yield* channel.awaitAttached(key, "5 seconds");
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "recording", ...key, recording: true });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-1" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-1" }, "5 seconds");
      expect(channel.isShown(key)).toBe(false);
      expect(channel.isRecording(key)).toBe(true);

      const shown = yield* channel.awaitShown(key, "5 seconds").pipe(Effect.forkChild);
      yield* send({ type: "shown", ...key, shown: true });
      expect(yield* Fiber.join(shown)).toBe(true);
      expect(channel.isShown(key)).toBe(true);

      yield* send({ type: "shown", ...key, shown: false });
      yield* send({ type: "detached", ...key });
      yield* send({ type: "attached", threadId: key.threadId, tabId: "sentinel-3" });
      yield* channel.awaitAttached({ threadId: key.threadId, tabId: "sentinel-3" }, "5 seconds");
      expect(channel.isShown(key)).toBe(true);
      expect(channel.isRecording(key)).toBe(false);
    }),
  ),
);

it.effect("a popup window that closes before its tab attaches ends the wait for it", () =>
  withChannel((channel, send) =>
    Effect.gen(function* () {
      const key = { threadId: "thread-1", tabId: "popup-tab" };
      // The test clock never reaches the timeout, so only the detach can end this wait.
      const waiting = yield* channel
        .awaitAttached(key, "1 minute")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* send({ type: "detached", ...key });
      expect(yield* Fiber.join(waiting)).toBe(false);
    }),
  ),
);
