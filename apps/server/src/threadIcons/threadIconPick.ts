import {
  THREAD_ICON_COLORS,
  type ThreadIcon,
  type ThreadIconColor,
} from "@t3tools/contracts/threadIcon";
import { THREAD_ICON_GLYPHS } from "@t3tools/shared/threadIconGlyphs";

import { GENERAL_THREAD_ICONS, THREAD_ICON_SEARCH_WORDS } from "./threadIconCatalog.ts";

const CANDIDATES = 40;
const MIN_CANDIDATES = 10;
const MATCHES_PER_WORD = 4;
const WIDE_MATCHES_PER_WORD = 20;
/** Emoji already in use the prompt lists; more only lengthens it. */
export const AVOID_EMOJI_LIMIT = 100;

const ALL_GLYPHS = Object.keys(THREAD_ICON_GLYPHS);
const RGI_EMOJI = /^\p{RGI_Emoji}$/v;

const isBundledThreadGlyph = (name: string): boolean => Object.hasOwn(THREAD_ICON_GLYPHS, name);

/**
 * `value` as one emoji, or null. Models and agents often drop the variation selector that makes
 * a symbol like ⚙ an emoji, so it is added back when that makes one.
 */
function singleEmoji(value: string): string | null {
  if (RGI_EMOJI.test(value)) return value;
  const withSelector = `${value}\uFE0F`;
  return RGI_EMOJI.test(withSelector) ? withSelector : null;
}

/** The icon as it should be stored, or why it can't be. Agents and auto-pick go through this. */
export function checkThreadIcon(
  icon: ThreadIcon,
): { readonly icon: ThreadIcon } | { readonly problem: string } {
  if (icon.kind === "emoji") {
    const value = singleEmoji(icon.value);
    return value === null
      ? { problem: `${icon.value} is not a single emoji.` }
      : { icon: { kind: "emoji", value } };
  }
  return isBundledThreadGlyph(icon.value)
    ? { icon }
    : {
        problem: `${icon.value} is not one of T3 Code's thread icon glyphs. Use a common Phosphor icon name such as rocket-launch, bug, database, git-pull-request or wrench, or an emoji.`,
      };
}

function searchGlyphs(word: string, limit: number): string[] {
  const out: string[] = [];
  for (const name of ALL_GLYPHS) {
    if (name.includes(word) || THREAD_ICON_SEARCH_WORDS[name]?.some((tag) => tag.includes(word))) {
      out.push(name);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/**
 * Glyph names to offer for a title: a few keyword matches plus the general list, minus names
 * other open threads use. When too few are free, keyword matches widen and every glyph is
 * offered; when all are taken, repeats are allowed.
 */
export function threadIconCandidates(
  title: string,
  taken: ReadonlySet<string> = new Set(),
): string[] {
  const words = new Set(title.toLowerCase().match(/[a-z]{3,}/g) ?? []);
  const offer = (perWord: number, general: ReadonlyArray<string>) => {
    const matched = [...words].flatMap((word) => searchGlyphs(word, perWord));
    return { names: [...new Set([...matched, ...general])], limit: CANDIDATES + matched.length };
  };
  const free = ({ names, limit }: ReturnType<typeof offer>) =>
    names.filter((name) => !taken.has(name)).slice(0, limit);
  const usual = free(offer(MATCHES_PER_WORD, GENERAL_THREAD_ICONS));
  if (usual.length >= MIN_CANDIDATES) return usual;
  const wide = offer(WIDE_MATCHES_PER_WORD, ALL_GLYPHS);
  const open = free(wide);
  return open.length > 0 ? open : wide.names.slice(0, wide.limit);
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The least-used color among other open threads' glyphs, skipping colors already drawn with
 * the same glyph. Ties break by the thread id, so one thread always gets the same answer.
 */
export function pickThreadIconColor(
  inUse: ReadonlyArray<ThreadIcon>,
  glyph: string,
  threadId: string,
): ThreadIconColor {
  const glyphs = inUse.filter((icon) => icon.kind === "phosphor");
  const sameGlyph = new Set(glyphs.flatMap((icon) => (icon.value === glyph ? [icon.color] : [])));
  const open = THREAD_ICON_COLORS.filter((color) => !sameGlyph.has(color));
  const pool = open.length > 0 ? open : THREAD_ICON_COLORS;
  const uses = (color: ThreadIconColor) => glyphs.filter((icon) => icon.color === color).length;
  const fewest = Math.min(...pool.map(uses));
  const tied = pool.filter((color) => uses(color) === fewest);
  return tied[fnv1a(threadId) % tied.length] ?? "graphite";
}

/** The model's answer as an icon, or null when it isn't one of the choices it was given. */
export function parseThreadIconAnswer(
  mode: "icons" | "emoji",
  answer: string,
  candidates: ReadonlyArray<string>,
): { readonly kind: "phosphor" | "emoji"; readonly value: string } | null {
  const value = answer.trim();
  if (mode === "emoji") {
    const emoji = singleEmoji(value);
    return emoji === null ? null : { kind: "emoji", value: emoji };
  }
  return candidates.includes(value) ? { kind: "phosphor", value } : null;
}
