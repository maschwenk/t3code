import { describe, expect, it, vi } from "vite-plus/test";

import { FloorAnimator, type FloorSprite } from "./floorAnimator";
import { NO_MOTION, assignSeats, planTravel } from "./floorLayout";
import { EMPTY_FLOOR_STATE } from "./floorState";

// The node test environment has no animation frames; fake ones run on the fake clock.
function fakeFrames(): Disposable {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the fake clock installed above, so frames carry fake time like a browser's
    setTimeout(() => callback(performance.now()), 16),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: ReturnType<typeof setTimeout>) =>
    clearTimeout(handle),
  );
  return {
    [Symbol.dispose]() {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

function recordingSprite() {
  const attributes = new Map<string, string>();
  const sprite: FloorSprite = { setAttribute: (name, value) => void attributes.set(name, value) };
  return { sprite, attributes };
}

function position(transform: string | undefined): [number, number] {
  const [, x = "NaN", y = "NaN"] = /translate\(([-\d.]+) ([-\d.]+)\)/.exec(transform ?? "") ?? [];
  return [Number(x), Number(y)];
}

const fix = { id: "fix", title: "Fix the upload retry" };
const docs = { id: "docs", title: "Write the pairing guide" };
const QUEUED = { ...EMPTY_FLOOR_STATE, queued: [docs, fix] };
const PICKED_UP = { ...QUEUED, queued: [docs], working: [fix] };
const REVIEWED = { ...EMPTY_FLOOR_STATE, working: [docs], reviewing: [fix] };

function walks() {
  const queuedSeats = assignSeats(new Map(), QUEUED);
  const pickedSeats = assignSeats(queuedSeats, PICKED_UP);
  const first = planTravel(queuedSeats, pickedSeats, [], [], NO_MOTION);
  const reviewedSeats = assignSeats(pickedSeats, REVIEWED);
  const second = planTravel(pickedSeats, reviewedSeats, [], [], first);
  return { first: first.travellers, second: second.travellers };
}

describe("FloorAnimator", () => {
  it("moves a sprite along its walk and leaves no frame or timer behind once it settles", () => {
    using _frames = fakeFrames();
    const settled = vi.fn();
    const animator = new FloorAnimator(settled);
    const { sprite, attributes } = recordingSprite();
    animator.register("fix", sprite);

    animator.sync(walks().first);
    const start = attributes.get("transform");
    vi.advanceTimersByTime(400);
    expect(attributes.get("transform")).not.toBe(start);

    vi.advanceTimersByTime(10_000);
    expect(settled).toHaveBeenCalledWith(["fix"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels its frame and timer when the floor drops every walk", () => {
    using _frames = fakeFrames();
    const animator = new FloorAnimator(vi.fn());
    animator.register("fix", recordingSprite().sprite);
    animator.sync(walks().first);
    vi.advanceTimersByTime(200);

    animator.sync([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("turns a redirected robot around where it stands without hiding it", () => {
    using _frames = fakeFrames();
    const animator = new FloorAnimator(vi.fn());
    const { sprite, attributes } = recordingSprite();
    animator.register("fix", sprite);
    const { first, second } = walks();
    animator.sync(first);
    vi.advanceTimersByTime(900);
    const before = attributes.get("transform");

    animator.sync(second);
    expect(attributes.get("visibility")).toBe("visible");
    const [x, y] = position(attributes.get("transform"));
    const [beforeX, beforeY] = position(before);
    expect(x).toBe(beforeX);
    // Only the walking bob, at most 0.07 tiles high, may differ.
    expect(Math.abs(y - beforeY)).toBeLessThan(1.3);
  });
});
