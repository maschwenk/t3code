import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { CEO_OPTION_OUTSIDE_EFFECT_MAX_LENGTH, CeoBriefContent } from "./ceoMode.ts";
import sampleCards from "./ceoMode.sampleCards.json" with { type: "json" };

const decodeContent = Schema.decodeUnknownEffect(CeoBriefContent);
const CardJson = Schema.fromJsonString(CeoBriefContent);
const decodeCard = Schema.decodeUnknownEffect(CardJson);
const encodeCard = Schema.encodeEffect(CardJson);

// The text a brief-writing agent emits, including keys the card does not keep.
const cardText = (options: ReadonlyArray<string>) => `{
  "threadId": "thread-1",
  "title": "Fix the flaky upload test",
  "link": "https://example.test/threads/thread-1",
  "mode": "finished",
  "verdict": "decide",
  "confidence": "high",
  "headline": "The upload test fix is pushed and its pull request is green.",
  "needs": "Merge it, or ask for one more run.",
  "pendingQuestion": null,
  "options": [${options.join(", ")}],
  "recommended": 0,
  "spokenText": "The upload test fix is green. Merge it?",
  "snoozeUntil": null,
  "wakeReason": null,
  "looseEnds": [
    { "kind": "pr", "what": "Pull request still open", "evidence": "Checks passed at 9:40 AM." }
  ],
  "factsDigest": "pr=open;checks=green",
  "unverified": []
}`;

const merge = `{ "label": "Merge it", "messageToThread": "Merge the pull request.", "then": "keep" }`;
const mergeLater = `{
  "label": "Merge it, check again tomorrow",
  "messageToThread": "Merge it and report the nightly run.",
  "then": "snooze",
  "snoozeUntil": "2026-12-12T13:00:00.000Z"
}`;
const done = `{ "label": "Done here", "messageToThread": null, "then": "settle" }`;
const announce = `{
  "label": "Post the release note",
  "messageToThread": "Post the release note in the team channel.",
  "then": "keep",
  "outsideEffect": "Posts in the team channel as you: “The upload fix is out in 1.4.2.”"
}`;

it.effect("reads a writer's card JSON as is and writes `then` back out under the same name", () =>
  Effect.gen(function* () {
    const content = yield* decodeCard(cardText([merge, mergeLater, done]));
    assert.deepStrictEqual(
      content.options.map((option) => [option.label, option.after, option.snoozeUntil]),
      [
        ["Merge it", "keep", null],
        ["Merge it, check again tomorrow", "snooze", "2026-12-12T13:00:00.000Z"],
        ["Done here", "settle", null],
      ],
    );
    assert.strictEqual(content.looseEnds[0]?.coveredBy, null);
    assert.isFalse("title" in content);

    const encoded = yield* encodeCard(content);
    assert.include(encoded, `"then":"keep"`);
    assert.notInclude(encoded, `"after"`);
  }),
);

// The 28 cards the card test's writer produced, with their text swapped for filler of the same length.
it.effect("reads every sample card from the card test, each option's `then` included", () =>
  Effect.gen(function* () {
    const decoded = yield* Effect.forEach(sampleCards, (card) => decodeContent(card));
    assert.strictEqual(decoded.length, 28);
    assert.deepStrictEqual(
      decoded.flatMap((card) => card.options.map((option) => option.after)),
      sampleCards.flatMap((card) => card.options.map((option) => option.then)),
    );
  }),
);

it.effect("takes up to four options with labels up to 48 characters, and rejects more", () =>
  Effect.gen(function* () {
    const labelled = (length: number) => merge.replace("Merge it", "x".repeat(length));
    const fits = (options: ReadonlyArray<string>) =>
      decodeCard(cardText(options)).pipe(Effect.exit, Effect.map(Exit.isSuccess));
    assert.isTrue(yield* fits([labelled(48), mergeLater, done, merge]));
    assert.isFalse(yield* fits([labelled(49)]));
    assert.isFalse(yield* fits([merge, mergeLater, done, merge, done]));

    const effectOf = (length: number) =>
      announce.replace(/"outsideEffect": "[^"]*"/, `"outsideEffect": "${"x".repeat(length)}"`);
    assert.isTrue(yield* fits([effectOf(CEO_OPTION_OUTSIDE_EFFECT_MAX_LENGTH)]));
    assert.isFalse(yield* fits([effectOf(CEO_OPTION_OUTSIDE_EFFECT_MAX_LENGTH + 1)]));
  }),
);

it.effect(
  "reads what an option does outside the thread, and null from cards stored before options said",
  () =>
    Effect.gen(function* () {
      const content = yield* decodeCard(cardText([announce, done]));
      assert.deepStrictEqual(
        content.options.map((option) => option.outsideEffect),
        ["Posts in the team channel as you: “The upload fix is out in 1.4.2.”", null],
      );
      assert.include(yield* encodeCard(content), `"outsideEffect":null`);

      const stored = yield* Effect.forEach(sampleCards, (card) => decodeContent(card));
      assert.deepStrictEqual(
        [...new Set(stored.flatMap((card) => card.options.map((option) => option.outsideEffect)))],
        [null],
      );
    }),
);
