import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import FactoryFloor from "./FactoryFloor";
import { EMPTY_FLOOR_STATE, type FloorState } from "./floorState";

const fix = { id: "t1", title: "Fix the upload retry", model: "deepseek-v4.1-flash" };
const docs = { id: "t2", title: "Write the pairing guide", model: "claude-opus-5-5" };

const QUEUED: FloorState = {
  ...EMPTY_FLOOR_STATE,
  queued: [fix],
  working: [docs],
  needsYou: [{ id: "t3", title: "Post the release note?" }],
  friction: [{ id: "f1", title: "The build box was slow" }],
};
const PICKED_UP: FloorState = {
  ...QUEUED,
  queued: [],
  working: [docs, fix],
  friction: [...QUEUED.friction, { id: "f2", title: "The brief left out the repo path" }],
};

function prefersReducedMotion(reduce: boolean) {
  const realMatchMedia = window.matchMedia.bind(window);
  return vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query !== "(prefers-reduced-motion: reduce)") return realMatchMedia(query);
    return {
      matches: reduce,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList;
  });
}

const walker = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-floor-traveller='${id}']`);
const seatedRobot = (container: HTMLElement, id: string) =>
  container.querySelector(`[data-floor-robot='${id}']`);

describe("FactoryFloor", () => {
  it("opens the needs-you items from the manager's office and other stations by name", async () => {
    const onOpenNeedsYou = vi.fn();
    const onSelectStation = vi.fn();
    await using screen = await render(
      <FactoryFloor
        state={QUEUED}
        onOpenNeedsYou={onOpenNeedsYou}
        onSelectStation={onSelectStation}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Needs you 1" }));
    expect(onOpenNeedsYou).toHaveBeenCalledOnce();
    expect(onSelectStation).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Queued 1" }));
    await userEvent.click(screen.getByRole("button", { name: "Complaints 1" }));
    expect(onSelectStation.mock.calls).toEqual([["queued"], ["friction"]]);
    expect(onOpenNeedsYou).toHaveBeenCalledOnce();
  });

  it("walks a picked-up task from the mail cart to a desk, then seats it", async () => {
    using _motion = prefersReducedMotion(false);
    await using screen = await render(<FactoryFloor state={QUEUED} />);
    using _frames = fakeTimers();
    await screen.rerender(<FactoryFloor state={PICKED_UP} />);

    expect(walker(screen.container, "t1")).not.toBeNull();
    expect(walker(screen.container, "floor:manager")).not.toBeNull();
    expect(seatedRobot(screen.container, "t1")).toBeNull();
    const start = walker(screen.container, "t1")!.getAttribute("transform");
    expect(start).toMatch(/^translate\(/);

    await act(() => vi.advanceTimersByTime(500));
    expect(walker(screen.container, "t1")!.getAttribute("transform")).not.toBe(start);

    await act(() => vi.advanceTimersByTime(10_000));
    expect(screen.container.querySelector("[data-floor-traveller]")).toBeNull();
    expect(seatedRobot(screen.container, "t1")).not.toBeNull();
  });

  it("moves robots at once, with no walks or trash trips, under reduced motion", async () => {
    using _motion = prefersReducedMotion(true);
    await using screen = await render(<FactoryFloor state={QUEUED} />);
    await screen.rerender(<FactoryFloor state={PICKED_UP} />);

    await expect.element(screen.getByRole("button", { name: "Working 2" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Complaints 2" })).toBeVisible();
    expect(screen.container.querySelector("[data-floor-traveller]")).toBeNull();
    expect(seatedRobot(screen.container, "t1")).not.toBeNull();
    expect(screen.container.querySelector("[data-floor-envelope='t1']")).toBeNull();
  });
});
