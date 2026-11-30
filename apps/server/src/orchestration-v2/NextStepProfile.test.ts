import { assert, describe, it } from "@effect/vitest";

import {
  nextStepProfileDue,
  nextStepProfileNotes,
  nextStepProfileUpdatedOn,
  splitNextStepProfile,
  withLearnedSection,
} from "./NextStepProfile.ts";

const handWritten = [
  "# Next-step pills",
  "",
  "## My notes",
  "",
  "- I say full send when I trust the plan.",
  "- ## Learned is a heading I sometimes quote inline.",
  "",
  "## Learned",
  "",
  "<!-- learned 2026-11-29 from 40 recent answers -->",
  "- Taps yes on concrete offers.",
  "",
].join("\n");

describe("next-step profile file", () => {
  it("rewrites only the Learned section and keeps the user's notes byte for byte", () => {
    const next = withLearnedSection(handWritten, "- Types corrections in lowercase.", {
      date: "2026-11-30",
      examples: 120,
    });
    const notesBlock = handWritten.slice(0, handWritten.indexOf("## Learned"));
    assert.isTrue(next.startsWith(notesBlock));
    assert.notInclude(next, "Taps yes on concrete offers");
    assert.include(next, "- Types corrections in lowercase.");
    assert.equal(nextStepProfileUpdatedOn(next), "2026-11-30");
    assert.equal(
      nextStepProfileNotes(next),
      "- I say full send when I trust the plan.\n- ## Learned is a heading I sometimes quote inline.",
    );
    assert.equal(splitNextStepProfile(next).learned, "- Types corrections in lowercase.");
  });

  it("starts from a template when the file is missing, and appends a Learned section when its heading is gone", () => {
    const created = withLearnedSection("", "- Settles finished threads.", {
      date: "2026-11-30",
      examples: 3,
    });
    assert.include(created, "## My notes");
    assert.equal(splitNextStepProfile(created).learned, "- Settles finished threads.");

    const noHeading = "Just my own notes, no headings.\n";
    const appended = withLearnedSection(noHeading, "- Prefers draft PRs.", {
      date: "2026-11-30",
      examples: 3,
    });
    assert.isTrue(appended.startsWith("Just my own notes, no headings."));
    assert.equal(splitNextStepProfile(appended).learned, "- Prefers draft PRs.");
  });
});

describe("nextStepProfileDue", () => {
  it("runs once a day, on the first check at or after 3 AM", () => {
    assert.isFalse(nextStepProfileDue({ date: "2026-11-30", hour: 2 }, "2026-11-29"));
    assert.isTrue(nextStepProfileDue({ date: "2026-11-30", hour: 3 }, "2026-11-29"));
    assert.isTrue(nextStepProfileDue({ date: "2026-11-30", hour: 14 }, null));
    assert.isFalse(nextStepProfileDue({ date: "2026-11-30", hour: 4 }, "2026-11-30"));
  });
});
