import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Named so every client draws the same palette; the order is the auto-pick tiebreak order. */
export const THREAD_ICON_COLORS = [
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "purple",
  "pink",
  "graphite",
] as const;
export const ThreadIconColor = Schema.Literals(THREAD_ICON_COLORS);
export type ThreadIconColor = typeof ThreadIconColor.Type;

const ThreadIconGlyphName = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);

// Whether the value is one emoji is checked where icons are written, not on every decode.
const ThreadIconEmoji = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32));

/**
 * Shown before a thread's title. `phosphor` names a glyph from the bundled Phosphor set, drawn
 * white on a `color` square; clients skip names they don't bundle.
 */
export const ThreadIcon = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("phosphor"),
    value: ThreadIconGlyphName,
    color: ThreadIconColor,
  }),
  Schema.Struct({
    kind: Schema.Literal("emoji"),
    value: ThreadIconEmoji,
  }),
]);
export type ThreadIcon = typeof ThreadIcon.Type;

export const ThreadIconSetBy = Schema.Literals(["auto", "agent", "user"]);
export type ThreadIconSetBy = typeof ThreadIconSetBy.Type;

/** Icons read back from storage or a peer. Lenient so a later icon kind never fails a whole thread. */
export const StoredThreadIcon = Schema.NullOr(ThreadIcon).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);
export const StoredThreadIconSetBy = Schema.NullOr(ThreadIconSetBy).pipe(
  Schema.catchDecoding(() => Effect.succeedSome(null)),
);

/** `icons` picks Phosphor glyphs, `emoji` picks emoji, `off` picks nothing and hides icons. */
export const ThreadIconsMode = Schema.Literals(["icons", "emoji", "off"]);
export type ThreadIconsMode = typeof ThreadIconsMode.Type;

/**
 * Whether a write from `source` may replace an icon last set by `current`. A person's choice
 * stands against agents unless forced and against auto-pick always; auto-pick also yields to
 * agents.
 */
export function canSetThreadIcon(
  current: ThreadIconSetBy | null | undefined,
  source: ThreadIconSetBy,
  force = false,
): boolean {
  if (source === "user" || current == null || current === "auto") return true;
  if (source === "auto") return false;
  return current === "agent" || force;
}
