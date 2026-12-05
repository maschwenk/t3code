import { describe, expect, it } from "vite-plus/test";

import { splitForMiddleTruncate } from "./middle-truncate";

describe("splitForMiddleTruncate", () => {
  it("keeps a short last path segment whole", () => {
    expect(splitForMiddleTruncate("feature/ui-polish")).toEqual({
      head: "feature/",
      tail: "ui-polish",
    });
  });

  it("keeps combining marks with their base letter", () => {
    expect(splitForMiddleTruncate("t3/abcdefghijklmnopqrstuvwxye\u0301abcdefghi")?.tail).toBe(
      "e\u0301abcdefghi",
    );
    expect(splitForMiddleTruncate("t3/परीक्षणशाखानयापेजबदलावक")?.tail).toBe("यापेजबदलावक");
  });
});
