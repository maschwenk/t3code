import type { CeoActResult, CeoCard, CeoModeError } from "@t3tools/contracts/ceoMode";
import * as Effect from "effect/Effect";

import type { CeoVoiceClaudeError, ClaudeMessage, ClaudeReply } from "./CeoVoiceClaude.ts";
import { planVoiceAction, type VoiceAct } from "./voiceActions.ts";

/** A read of more of the thread, then one more answer; never a loop. */
const MAX_ROUNDS = 2;

export const SOMETHING_WENT_WRONG = "Something went wrong on my side; nothing changed.";

export interface VoiceTurnDeps {
  readonly ask: (
    messages: ReadonlyArray<ClaudeMessage>,
  ) => Effect.Effect<ClaudeReply, CeoVoiceClaudeError>;
  readonly readMore: (what: string) => Effect.Effect<string>;
  /** Queues the action on the card through `ceo.act`; a failure means it was not taken. */
  readonly act: (act: VoiceAct) => Effect.Effect<CeoActResult, CeoModeError>;
}

export interface VoiceTurnResult {
  /** What the voice says: the readback, an answer, or why nothing changed. */
  readonly say: string;
  readonly acted: { readonly act: VoiceAct; readonly result: CeoActResult } | null;
  readonly calls: ReadonlyArray<{
    readonly ms: number;
    readonly stopReason: string | null;
    readonly route: ClaudeReply["route"];
  }>;
  /** Why the turn failed, for logs; null when it worked. */
  readonly failure: string | null;
}

const NOT_RUN = "Not run: read first, then call it again if it is still wanted.";

/**
 * One request from the user, start to finish: ask Claude, act on at most one action tool through
 * `ceo.act`, and say what happened. Claude's own words never change anything; a reply cut off or
 * refused acts on nothing.
 */
export const runVoiceTurn = Effect.fn("CeoVoice.turn")(function* (
  deps: VoiceTurnDeps,
  input: { readonly card: CeoCard; readonly userContent: string; readonly nowMs: number },
) {
  const messages: Array<ClaudeMessage> = [{ role: "user", content: input.userContent }];
  const calls: Array<{ ms: number; stopReason: string | null; route: ClaudeReply["route"] }> = [];
  const failed = (failure: string): VoiceTurnResult => ({
    say: SOMETHING_WENT_WRONG,
    acted: null,
    calls,
    failure,
  });
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const reply = yield* deps.ask(messages).pipe(Effect.result);
    if (reply._tag === "Failure") return failed(reply.failure.detail);
    const { stopReason, toolCalls, text, ms, route } = reply.success;
    calls.push({ ms, stopReason, route });
    if (stopReason === "max_tokens" || stopReason === "refusal") {
      return failed(`the reply stopped early (${stopReason})`);
    }
    if (toolCalls.length === 0) {
      // A model can narrate success instead of calling the tool. No action was taken here.
      const claimsAction =
        /^(?:done|sent|settled|snoozed|consider it done)\b|\bi(?:['’]ve| have)? (?:just )?(?:did (?:it|that|this)|sent|answered|settled|snoozed|replied|merged|posted|delivered)\b/i.test(
          text.trim(),
        );
      return {
        say: claimsAction
          ? "I didn't take an action on that request."
          : text === ""
            ? "Sorry, say that again?"
            : text,
        acted: null,
        calls,
        failure: null,
      };
    }
    const plan = planVoiceAction(toolCalls, input.card, input.nowMs);
    if (plan.readMore !== null) {
      if (round === MAX_ROUNDS) return failed("read_more on the last round");
      const found = yield* deps.readMore(plan.readMore);
      messages.push(
        { role: "assistant", content: reply.success.content },
        {
          role: "user",
          content: toolCalls.map((call) => ({
            type: "tool_result",
            tool_use_id: call.id,
            content: call.name === "read_more" ? found : NOT_RUN,
            ...(call.name === "read_more" ? {} : { is_error: true }),
          })),
        },
      );
      continue;
    }
    if (plan.act === null) {
      return {
        say: plan.problems.join(" ") || SOMETHING_WENT_WRONG,
        acted: null,
        calls,
        failure: null,
      };
    }
    const result = yield* deps.act(plan.act).pipe(Effect.result);
    if (result._tag === "Failure") return failed(`ceo.act failed: ${result.failure.reason}`);
    const outcome = result.success;
    const said =
      outcome.outcome === "stale" ? `Nothing changed: ${outcome.reason}` : plan.act.readback;
    return {
      say: [said, ...plan.problems].join(" "),
      acted: { act: plan.act, result: outcome },
      calls,
      failure: null,
    };
  }
  return failed("no answer");
});
