import type { ThreadIconColor } from "@t3tools/contracts/threadIcon";

/**
 * Top and bottom of each icon square's vertical gradient. Dark enough for a white glyph on both
 * light and dark backgrounds, so one palette serves both themes.
 */
export const THREAD_ICON_GRADIENTS: Readonly<Record<ThreadIconColor, readonly [string, string]>> = {
  red: ["#f75455", "#db383e"],
  orange: ["#e56831", "#cb4f10"],
  amber: ["#be811d", "#a36b01"],
  green: ["#35a053", "#11883c"],
  teal: ["#329d8b", "#078574"],
  cyan: ["#2597c8", "#037fac"],
  blue: ["#2f8cff", "#0c74e4"],
  indigo: ["#7082ff", "#5b68ee"],
  violet: ["#9d74fe", "#875be5"],
  purple: ["#c266e7", "#a94ecd"],
  pink: ["#f05293", "#d4377c"],
  graphite: ["#8a8d95", "#73767e"],
};

/** The glyph's size inside a square of `size`, as Forge draws it. */
export const threadIconGlyphSize = (size: number): number =>
  size <= 14 ? 10 : size <= 16 ? 12 : size <= 20 ? 14 : Math.round(size * 0.68);
