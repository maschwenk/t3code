import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

function viewer(scrollHeight: number, height = 500) {
  const instance = { scrollHeight, height, getHeight: () => 0, getScrollHeight: () => 0 };
  instance.getHeight = () => instance.height;
  instance.getScrollHeight = () => instance.scrollHeight;
  const scrolls: CodeViewScrollTarget[] = [];
  return {
    instance,
    scrolls,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => scrolls.push(target),
  };
}

function mount(
  scopeKey: string,
  view: ReturnType<typeof viewer>,
  settled = true,
  loadMore: (() => void) | null = null,
) {
  const restore = createCodeViewScrollRestore();
  restore.update(scopeKey, settled, loadMore);
  restore.attach(view);
  return restore;
}

describe("createCodeViewScrollRestore", () => {
  it("puts a remounted viewer back at its scope's position, not another scope's", () => {
    const first = viewer(10_000);
    mount("thread-a", first).onScroll(4000, first.instance);
    const other = viewer(10_000);
    mount("thread-b", other).onScroll(1200, other.instance);

    const again = viewer(10_000);
    mount("thread-a", again);
    // Pierre subtracts the 32px sticky header from an unclamped position target.
    expect(again.scrolls).toEqual([{ type: "position", position: 4032 }]);
  });
});
