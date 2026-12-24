import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { canSetThreadIcon, StoredThreadIcon } from "./threadIcon.ts";

describe("canSetThreadIcon", () => {
  it("lets auto-pick fill only icons nobody chose", () => {
    expect(canSetThreadIcon(null, "auto")).toBe(true);
    expect(canSetThreadIcon("auto", "auto")).toBe(true);
    expect(canSetThreadIcon("agent", "auto")).toBe(false);
    expect(canSetThreadIcon("user", "auto")).toBe(false);
  });

  it("keeps a person's choice from agents unless the person asked for a change", () => {
    expect(canSetThreadIcon("agent", "agent")).toBe(true);
    expect(canSetThreadIcon("user", "agent")).toBe(false);
    expect(canSetThreadIcon("user", "agent", true)).toBe(true);
    expect(canSetThreadIcon("agent", "user")).toBe(true);
  });
});

describe("StoredThreadIcon", () => {
  it("reads an icon kind from a newer peer as no icon instead of failing the thread", () => {
    const decode = Schema.decodeUnknownSync(StoredThreadIcon);
    expect(decode({ kind: "phosphor", value: "bug", color: "red" })).toEqual({
      kind: "phosphor",
      value: "bug",
      color: "red",
    });
    expect(decode({ kind: "sticker", value: "party" })).toBeNull();
    expect(decode({ kind: "phosphor", value: "bug", color: "chartreuse" })).toBeNull();
  });
});
