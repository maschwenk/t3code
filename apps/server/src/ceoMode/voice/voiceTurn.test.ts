import type { CeoActResult } from "@t3tools/contracts/ceoMode";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NOW_MS } from "../testkit.ts";
import { CeoVoiceClaudeError, type ClaudeMessage, type ClaudeReply } from "./CeoVoiceClaude.ts";
import type { VoiceAct, VoiceToolCall } from "./voiceActions.ts";
import { runVoiceTurn, SOMETHING_WENT_WRONG } from "./voiceTurn.ts";
import { voiceCard } from "./voiceTestCards.ts";

const isClaudeError = Schema.is(CeoVoiceClaudeError);

const PENDING: CeoActResult = {
  outcome: "pending",
  actionId: "action:1",
  commitsAt: "2026-12-10T15:00:05.000Z",
  summary: "Merge it",
};

function reply(
  calls: ReadonlyArray<VoiceToolCall>,
  options: { readonly text?: string; readonly stopReason?: string } = {},
): ClaudeReply {
  const text = options.text ?? "";
  return {
    route: "http",
    stopReason: options.stopReason ?? (calls.length > 0 ? "tool_use" : "end_turn"),
    content: [
      ...(text === "" ? [] : [{ type: "text", text }]),
      ...calls.map((call) => ({ type: "tool_use", ...call })),
    ],
    toolCalls: calls,
    text,
    ms: 900,
  };
}

/** Claude answers from `replies` in order; `ceo.act` answers `result`. */
function scripted(
  replies: ReadonlyArray<ClaudeReply | CeoVoiceClaudeError>,
  result: CeoActResult = PENDING,
) {
  const asked: Array<ReadonlyArray<ClaudeMessage>> = [];
  const acts: Array<VoiceAct> = [];
  const reads: Array<string> = [];
  const deps = {
    ask: (messages: ReadonlyArray<ClaudeMessage>) =>
      Effect.suspend(() => {
        asked.push([...messages]);
        const next = replies[asked.length - 1];
        if (next === undefined) return Effect.fail(new CeoVoiceClaudeError({ detail: "no reply" }));
        return isClaudeError(next) ? Effect.fail(next) : Effect.succeed(next);
      }),
    readMore: (what: string) =>
      Effect.sync(() => {
        reads.push(what);
        return "assistant: CI passed on the second run.";
      }),
    act: (act: VoiceAct) =>
      Effect.sync(() => {
        acts.push(act);
        return result;
      }),
  };
  const run = runVoiceTurn(deps, { card: voiceCard(), userContent: "go with one", nowMs: NOW_MS });
  return { run, asked, acts, reads };
}

const pick = {
  id: "toolu_pick",
  name: "option",
  input: { number: 1, readback: "Done, I merged it." },
};

describe("runVoiceTurn", () => {
  it.effect(
    "acknowledges a pending pick without repeating the model’s false claim of success",
    () =>
      Effect.gen(function* () {
        const turn = scripted([reply([pick])]);
        const result = yield* turn.run;
        assert.deepStrictEqual(turn.acts, [
          { action: { kind: "option", index: 0 }, readback: "Sending option one: Merge it." },
        ]);
        assert.strictEqual(result.say, "Sending option one: Merge it.");
        assert.deepStrictEqual(result.acted?.result, PENDING);
      }),
  );

  it.effect("changes nothing when Claude only talks, even about an action", () =>
    Effect.gen(function* () {
      const turn = scripted([reply([], { text: "Done, I merged it." })]);
      const result = yield* turn.run;
      assert.deepStrictEqual(turn.acts, []);
      assert.isNull(result.acted);
      assert.strictEqual(result.say, "I didn't take an action on that request.");
    }),
  );

  it.effect("reads more of the thread, then acts on the answer that follows", () =>
    Effect.gen(function* () {
      const turn = scripted([
        reply([
          { id: "toolu_read", name: "read_more", input: { what: "the CI run" } },
          { id: "toolu_early", name: "settle", input: {} },
        ]),
        reply([pick]),
      ]);
      const result = yield* turn.run;
      assert.deepStrictEqual(turn.reads, ["the CI run"]);
      assert.deepStrictEqual(
        turn.acts.map((act) => act.action),
        [{ kind: "option", index: 0 }],
      );
      assert.strictEqual(result.say, "Sending option one: Merge it.");
      // The settle asked for alongside the read was not run, and Claude is told so.
      assert.deepStrictEqual(turn.asked[1]?.[2], {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_read",
            content: "assistant: CI passed on the second run.",
          },
          {
            type: "tool_result",
            tool_use_id: "toolu_early",
            content: "Not run: read first, then call it again if it is still wanted.",
            is_error: true,
          },
        ],
      });
    }),
  );

  it.effect("never acts on a reply that was cut off or refused, or asks to read twice", () =>
    Effect.gen(function* () {
      for (const replies of [
        [reply([pick], { stopReason: "max_tokens" })],
        [reply([pick], { stopReason: "refusal" })],
        [
          reply([{ id: "toolu_a", name: "read_more", input: { what: "the PR" } }]),
          reply([{ id: "toolu_b", name: "read_more", input: { what: "the diff" } }]),
        ],
        [new CeoVoiceClaudeError({ detail: "HTTP 529" })],
      ]) {
        const turn = scripted(replies);
        const result = yield* turn.run;
        assert.deepStrictEqual(turn.acts, []);
        assert.strictEqual(result.say, SOMETHING_WENT_WRONG);
        assert.isNotNull(result.failure);
      }
    }),
  );

  it.effect("says nothing changed when the card moved on before the action", () =>
    Effect.gen(function* () {
      const turn = scripted([reply([pick])], {
        outcome: "stale",
        reason: "The thread started a new run.",
      });
      const result = yield* turn.run;
      assert.strictEqual(result.say, "Nothing changed: The thread started a new run.");
    }),
  );
});
