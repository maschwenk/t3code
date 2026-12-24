import { CeoModeError } from "@t3tools/contracts/ceoMode";
import { CeoVoiceError } from "@t3tools/contracts/ceoVoice";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { CeoVoiceSendOutcome, CeoVoiceStreamEnd, CeoVoiceTransport } from "./ceoVoice.ts";
import type * as EnvironmentRegistry from "./connection/registry.ts";
import { createEnvironmentRpcCommand, runEnvironmentRpcStream } from "./state/runtime.ts";

const isVoiceError = Schema.is(CeoVoiceError);
const isCeoModeError = Schema.is(CeoModeError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

const failureOf = (cause: Cause.Cause<unknown>): unknown =>
  cause.reasons.find((reason) => reason._tag === "Fail")?.error;

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error && error.message.trim() !== "" ? error.message : fallback;

/** How a voice stream that the client did not close ended. */
export function ceoVoiceStreamEnd(exit: Exit.Exit<unknown, unknown>): CeoVoiceStreamEnd {
  if (Exit.isSuccess(exit)) return { kind: "closed" };
  const error = failureOf(exit.cause);
  if (isVoiceError(error)) return { kind: "failed", reason: error.reason, message: error.message };
  if (isCeoModeError(error)) return { kind: "failed", reason: "disabled", message: error.message };
  if (isAuthorizationError(error)) {
    return { kind: "failed", reason: "unauthorized", message: messageOf(error, "Not allowed.") };
  }
  // A dropped socket, a closed RPC client (an interrupt), or no session yet.
  return {
    kind: "failed",
    reason: "lost",
    message: messageOf(error, "The connection to this machine dropped."),
  };
}

function sendOutcome(cause: Cause.Cause<unknown>): CeoVoiceSendOutcome {
  const error = failureOf(cause);
  return isVoiceError(error) && error.reason === "unknown_session" ? "unknown_session" : "failed";
}

/**
 * CEO mode voice's two RPCs on one environment, with the operate-scope check card actions use.
 * Pass the platform's connection atom runtime and its registry.
 */
export function createCeoVoiceTransport<R, E>(options: {
  readonly runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
}): CeoVoiceTransport {
  const { runtime, registry, environmentId } = options;
  const send = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:ceo-voice:send",
    tag: WS_METHODS.ceoVoiceSend,
  });
  return {
    connect: (input, handlers) => {
      let closedHere = false;
      const fiber = Effect.runFork(
        runEnvironmentRpcStream(
          runtime,
          registry,
          { environmentId, tag: WS_METHODS.ceoVoiceConnect, input },
          handlers.onEvent,
        ),
      );
      fiber.addObserver((exit) => {
        if (!closedHere) handlers.onEnd(ceoVoiceStreamEnd(exit));
      });
      return () => {
        if (closedHere) return;
        closedHere = true;
        Effect.runFork(Fiber.interrupt(fiber));
      };
    },
    send: (input) =>
      Effect.runPromise(
        send.run(registry, { environmentId, input }).pipe(
          Effect.as<CeoVoiceSendOutcome>("sent"),
          Effect.catchCause((cause) => Effect.succeed(sendOutcome(cause))),
        ),
      ),
  };
}
