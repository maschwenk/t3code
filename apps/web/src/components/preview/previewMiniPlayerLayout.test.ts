import { describe, expect, it } from "vite-plus/test";

import {
  clampPreviewMiniPlayerPosition,
  PREVIEW_MINI_PLAYER_EDGE_GAP,
  type PreviewMiniPlayerObstacles,
  resizePreviewMiniPlayer,
  resolvePreviewMiniPlayerFrame,
} from "./previewMiniPlayerLayout";

const container = { width: 1_000, height: 700 };
const source = { width: 1_600, height: 1_000 };
const gap = PREVIEW_MINI_PLAYER_EDGE_GAP;
const composer = { left: 100, right: 900, height: 150 };
const obstacles: PreviewMiniPlayerObstacles = { composer, detailsCard: null };
const tallComposer: PreviewMiniPlayerObstacles = {
  composer: { ...composer, height: 300 },
  detailsCard: null,
};
const detailsCard = { left: 680, right: 988, bottom: 260 };
const withCard: PreviewMiniPlayerObstacles = { composer, detailsCard };

describe("resolvePreviewMiniPlayerFrame", () => {
  it("shrinks to the space above the composer without losing the stored width", () => {
    const frame = resolvePreviewMiniPlayerFrame({
      width: 800,
      position: { x: 100, y: 80 },
      source,
      container,
      obstacles: tallComposer,
    });
    expect(frame).toEqual({ x: 100, y: PREVIEW_MINI_PLAYER_EDGE_GAP, width: 602, height: 376 });
  });
});

describe("resizePreviewMiniPlayer", () => {
  const start = { x: 300, y: 200, width: 320, height: 200 };

  it("projects corner motion onto the aspect-ratio diagonal", () => {
    expect(
      resizePreviewMiniPlayer({
        start,
        direction: "southeast",
        delta: { x: 20, y: 100 },
        source,
        container,
      }),
    ).toEqual({ x: 300, y: 200, width: 379, height: 237 });
  });

  it("stops at the container edge in the drag direction", () => {
    expect(
      resizePreviewMiniPlayer({
        start: { x: 600, y: 12, width: 320, height: 200 },
        direction: "east",
        delta: { x: 500, y: 0 },
        source,
        container,
      }),
    ).toEqual({ x: 600, y: 12, width: 388, height: 243 });
  });
});

describe("resolvePreviewMiniPlayerFrame with the details card", () => {
  it("opens under the inline details card with right edges aligned", () => {
    expect(
      resolvePreviewMiniPlayerFrame({
        width: null,
        position: null,
        source,
        container: { ...container, height: 900 },
        obstacles: withCard,
      }),
    ).toEqual({ x: 988 - 480, y: 260 + gap, width: 480, height: 300 });
  });

  it("opens left of the card when it cannot fit beneath it", () => {
    const tallCard = { ...withCard, detailsCard: { ...detailsCard, bottom: 480 } };
    expect(
      resolvePreviewMiniPlayerFrame({
        width: null,
        position: null,
        source,
        container,
        obstacles: tallCard,
      }),
    ).toEqual({ x: 680 - gap - 480, y: 700 - 150 - gap - 300, width: 480, height: 300 });
  });
});

describe("clampPreviewMiniPlayerPosition", () => {
  it("slides sideways past the composer when that is the shorter move", () => {
    expect(
      clampPreviewMiniPlayerPosition(
        { x: 850, y: 500 },
        container,
        { width: 60, height: 150 },
        obstacles,
      ),
    ).toEqual({ x: composer.right + gap, y: 500 });
  });
});
