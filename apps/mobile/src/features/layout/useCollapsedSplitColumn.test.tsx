import type { NavigationState } from "@react-navigation/native";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { useCollapsedSplitColumn } from "./useCollapsedSplitColumn";

const home = { key: "home", name: "Home" };
const draft = { key: "draft", name: "Thread" };
const picker = { key: "picker", name: "NewTaskProject" };
const addProject = { key: "add-project", name: "AddProject" };

// The events iOS 27.1 sent on a folded iPhone Duo for New chat, project picker, Add project, Chats,
// with the last two taps landing while the picker was still sliding in.
it("returns to the list when the closed pages have left the screen, even if one never appeared", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onTestFinished(() => void vi.unstubAllGlobals());
  const shown: string[] = [];
  const hostRef = { current: { show: (column: string) => shown.push(column) } as never };
  let split: ReturnType<typeof useCollapsedSplitColumn>;
  function Columns(props: { readonly open: (typeof draft)[]; readonly mounted: (typeof draft)[] }) {
    split = useCollapsedSplitColumn({
      hostRef,
      usesSplitView: false,
      compactColumn: props.open.length > 0 ? "secondary" : "primary",
      detailScreens: props.mounted,
      primaryKey: home.key,
      navigation: {
        getState: () =>
          ({
            key: "stack",
            index: props.open.length,
            routes: [home, ...props.open],
          }) as unknown as NavigationState,
        dispatch: (action) => expect.fail(`unexpected ${action.type}`),
      },
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  const render = (open: (typeof draft)[], mounted = open) =>
    act(() => root.render(<Columns open={open} mounted={mounted} />));
  const native = (type: Parameters<typeof split.followAppearance>[0], page: typeof draft) =>
    act(() => split.followAppearance(type, page.key));

  render([draft]);
  native("willAppear", draft);
  native("didAppear", draft);
  render([draft, picker]);
  native("willDisappear", draft);
  native("willAppear", picker);
  render([draft, picker, addProject]);
  render([], [draft, picker, addProject]);
  native("didDisappear", draft);
  native("didAppear", picker);
  render([], [picker, addProject]);
  expect(shown).toEqual([]);

  native("willDisappear", picker);
  native("didDisappear", picker);
  render([], [addProject]);
  expect(shown).toEqual(["primary"]);
});
