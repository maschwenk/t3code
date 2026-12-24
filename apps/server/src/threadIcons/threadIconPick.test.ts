import { describe, expect, it } from "@effect/vitest";

import {
  THREAD_ICON_COLORS,
  type ThreadIcon,
  type ThreadIconColor,
} from "@t3tools/contracts/threadIcon";

import {
  parseThreadIconAnswer,
  pickThreadIconColor,
  threadIconCandidates,
  checkThreadIcon,
} from "./threadIconPick.ts";
import { GENERAL_THREAD_ICONS } from "./threadIconCatalog.ts";

const glyph = (value: string, color: ThreadIconColor): ThreadIcon => ({
  kind: "phosphor",
  value,
  color,
});

describe("threadIconCandidates", () => {
  it("offers glyphs matching the title's words on top of the general list", () => {
    const candidates = threadIconCandidates("Order pizza for the team");
    // Pizza is not in the general list, so only the title's words could have offered it.
    expect(GENERAL_THREAD_ICONS).not.toContain("pizza");
    expect(candidates).toContain("pizza");
    expect(candidates).toContain("bug");
  });

  it("never offers a glyph another open thread uses while enough are free", () => {
    const taken = new Set(["database", "bug", "wrench"]);
    const candidates = threadIconCandidates("Fix the flaky database migration", taken);
    expect(candidates.filter((name) => taken.has(name))).toEqual([]);
    expect(candidates.length).toBeGreaterThanOrEqual(10);
  });

  it("widens to every glyph when the general list is used up", () => {
    const candidates = threadIconCandidates("Plan the week", new Set(GENERAL_THREAD_ICONS));
    expect(candidates.length).toBeGreaterThanOrEqual(10);
    expect(candidates.some((name) => GENERAL_THREAD_ICONS.includes(name))).toBe(false);
  });
});

describe("pickThreadIconColor", () => {
  it("picks the least-used color among other threads' glyphs", () => {
    const used = THREAD_ICON_COLORS.filter((color) => color !== "teal").map((color) =>
      glyph("star", color),
    );
    expect(pickThreadIconColor(used, "rocket-launch", "thread-1")).toBe("teal");
  });

  it("avoids colors already drawn with the same glyph even when they are least used", () => {
    // Every color is used once, so all tie; red and blue already sit behind a bug.
    const used = [
      ...THREAD_ICON_COLORS.filter((color) => color !== "red" && color !== "blue").map((color) =>
        glyph("star", color),
      ),
      glyph("bug", "red"),
      glyph("bug", "blue"),
    ];
    for (const threadId of ["a", "b", "c", "d", "e"]) {
      expect(["red", "blue"]).not.toContain(pickThreadIconColor(used, "bug", threadId));
    }
  });

  it("gives one thread the same color every time", () => {
    expect(pickThreadIconColor([], "bug", "thread-7")).toBe(
      pickThreadIconColor([], "bug", "thread-7"),
    );
  });
});

describe("parseThreadIconAnswer", () => {
  it("accepts only a glyph it offered", () => {
    expect(parseThreadIconAnswer("icons", " bug ", ["bug", "wrench"])).toEqual({
      kind: "phosphor",
      value: "bug",
    });
    expect(parseThreadIconAnswer("icons", "rocket-launch", ["bug", "wrench"])).toBeNull();
  });

  it("accepts one emoji, including ZWJ sequences, and nothing else", () => {
    expect(parseThreadIconAnswer("emoji", "🧑‍💻", [])).toEqual({ kind: "emoji", value: "🧑‍💻" });
    // Models often drop the variation selector; it is added back.
    expect(parseThreadIconAnswer("emoji", "⚙", [])).toEqual({ kind: "emoji", value: "⚙️" });
    expect(parseThreadIconAnswer("emoji", "🚀🚀", [])).toBeNull();
    expect(parseThreadIconAnswer("emoji", "rocket", [])).toBeNull();
  });
});

describe("checkThreadIcon", () => {
  it("rejects glyph names the clients don't bundle and text that isn't one emoji", () => {
    const rocket = { kind: "phosphor", value: "rocket-launch", color: "blue" } as const;
    expect(checkThreadIcon(rocket)).toEqual({ icon: rocket });
    expect(checkThreadIcon({ kind: "emoji", value: "🛠" })).toEqual({
      icon: { kind: "emoji", value: "🛠️" },
    });
    expect(checkThreadIcon({ kind: "phosphor", value: "not-a-glyph", color: "blue" })).toEqual({
      problem: expect.stringContaining("not one of T3 Code's thread icon glyphs"),
    });
    expect(checkThreadIcon({ kind: "emoji", value: "hi" })).toEqual({
      problem: expect.stringContaining("not a single emoji"),
    });
  });
});
