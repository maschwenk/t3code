import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  hiddenNavigationTabsOrDefault,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests"],
      "threads",
      "pullRequests",
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["threads", "issues"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues");
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "threads",
      "pullRequests",
      "usage",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["threads", "usage"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["threads", "issues", "usage"]);
  });

  it("leaves pull requests and issues off the Duo's rail until the user shows them", () => {
    const tabs = (saved: readonly string[] | undefined, duo: boolean) =>
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(
          hiddenNavigationTabsOrDefault(saved, duo),
          "threads",
          undefined,
        ),
      );
    expect(tabs(undefined, true)).toEqual(["threads", "usage"]);
    expect(tabs(["issues"], true)).toEqual(["threads", "pullRequests", "usage"]);
    expect(tabs(undefined, false)).toEqual(["threads", "pullRequests", "usage"]);
  });
});
