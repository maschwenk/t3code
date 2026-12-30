import { expect, it } from "vite-plus/test";

import { draftWithShortcut } from "./threadShortcuts";

it("sends the shortcut alone from an empty box, and after what was already typed", () => {
  expect(draftWithShortcut("", "Full send")).toBe("Full send");
  expect(draftWithShortcut("  \n", "Full send")).toBe("Full send");
  expect(draftWithShortcut("add a retry ", "Full send")).toBe("add a retry\n\nFull send");
});

it("does not repeat the shortcut when a failed send left it in the box", () => {
  const draft = draftWithShortcut("add a retry", "Full send");
  expect(draftWithShortcut(draft, "Full send")).toBe(draft);
  expect(draftWithShortcut("Full send", "Full send")).toBe("Full send");
  expect(draftWithShortcut("do not Full send", "Full send")).toBe("do not Full send\n\nFull send");
});
