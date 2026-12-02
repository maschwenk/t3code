import * as Effect from "effect/Effect";

// Adapters save a request, then its question or approval card, as separate events, and the
// alert starts on the request's. The card usually lands within milliseconds.
const CARD_POLL = "50 millis";
const CARD_POLLS = 40;

interface RequestContext {
  readonly request?: { readonly status: string } | undefined;
  readonly item?: unknown;
}

/**
 * Reads a request's context, rereading for up to two seconds while the request is pending but
 * its card is not saved yet. Returns the last read either way.
 */
export const awaitRequestCard = Effect.fn("PushAlert.awaitRequestCard")(function* <
  C extends RequestContext,
  E,
  R,
>(read: Effect.Effect<C, E, R>) {
  let context = yield* read;
  for (
    let polls = 0;
    polls < CARD_POLLS && context.request?.status === "pending" && context.item === undefined;
    polls++
  ) {
    yield* Effect.sleep(CARD_POLL);
    context = yield* read;
  }
  return context;
});
