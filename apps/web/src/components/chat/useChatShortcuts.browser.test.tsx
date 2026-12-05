import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { isPreviewFocused } from "~/lib/previewFocus";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { render } from "../../../test/render";
import type { ChatComposerHandle } from "./ChatComposer";
import { composerFloatingLayerProps } from "./composerEventScope";
import { useChatShortcuts } from "./useChatShortcuts";

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

const focusOnMount = (element: HTMLElement | null) => element?.focus();

const ctrl = (key: string, command: KeybindingCommand, shiftKey = false) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey, altKey: false, modKey: false },
});

// Stands in for the right panel's launcher, which needs the whole app around it. Like the
// real one it takes focus, advertises its letters in `data-surface-launcher-keys`, and
// claims one from its own window capture listener unless the key was already handled.
function Launcher(props: { keys: string; received: string[] }) {
  useEffect(() => {
    const claim = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const key = surfaceShortcutKey(event);
      if (key === null || !props.keys.toLowerCase().includes(key)) return;
      event.preventDefault();
      props.received.push(event.key);
    };
    window.addEventListener("keydown", claim, true);
    return () => window.removeEventListener("keydown", claim, true);
  }, [props.keys, props.received]);
  return (
    <div
      ref={focusOnMount}
      tabIndex={0}
      aria-label="Open a surface"
      data-surface-launcher-keys={props.keys}
    />
  );
}

// The chat's shortcut listener registers when the chat mounts, so a launcher that opens
// later registers after it. Tests mount the chat first and add the launcher by rerendering.
function Chat(props: {
  composerKeys: string[];
  launcher?: { keys: string; received: string[] };
  finds?: string[];
  toggles?: string[];
  stops?: string[];
  findCloses?: string[];
  scriptKeybindings?: ResolvedKeybindingsConfig;
  scriptsRan?: string[];
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [
      ctrl("f", "chat.find"),
      ctrl("m", "modelPicker.toggle", true),
      ctrl("x", "thread.stop", true),
    ],
    scriptKeybindings: props.scriptKeybindings ?? [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: props.findCloses !== undefined,
    // The stand-in composer implements only the methods these shortcut tests invoke.
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.composerKeys.push(key);
          return true;
        },
        isModelPickerOpen: () => false,
        toggleModelPicker: () => void props.toggles?.push("main"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("main"),
    commands: {
      "chat.find": () => void props.finds?.push("main"),
      "thread.stop": () => void props.stops?.push("main"),
    },
    fallback: (command) =>
      props.scriptsRan ? () => void props.scriptsRan?.push(command) : undefined,
  });
  return props.launcher ? <Launcher {...props.launcher} /> : null;
}

// router: false because the chat shortcuts and the launcher stand-in never navigate.
const options = { router: false } as const;

it("leaves the launcher's letters to the launcher, in either case", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("tT");

  expect(received).toEqual(["t", "T"]);
  expect(composerKeys).toEqual([]);
});

it("still types other letters into the composer while the launcher is open", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("a");

  expect(composerKeys).toEqual(["a"]);
  expect(received).toEqual([]);
});

const sideChatKeybindings: ResolvedKeybindingsConfig = [
  ctrl("m", "modelPicker.toggle", true),
  ctrl("x", "thread.stop", true),
  // The default find rule, with ctrl for mod so it matches on every platform.
  ...compileResolvedKeybindingsConfig([
    { key: "ctrl+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
  ]),
];

// A side chat in the main chat's right panel: no window listeners, only its pane's find and its
// composer's own chords. Passing `findCloses` opens its find.
function SideChat(props: {
  toggles: string[];
  stops: string[];
  finds?: string[];
  findCloses?: string[];
}) {
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
  useChatShortcuts({
    enabled: false,
    embedded: true,
    composerElement,
    keybindings: sideChatKeybindings,
    scriptKeybindings: [],
    getShortcutContext: () => ({ ...shortcutContext, previewFocus: isPreviewFocused() }),
    threadFindActive: props.findCloses !== undefined,
    composerRef: {
      current: {
        isModelPickerOpen: () => false,
        toggleModelPicker: () => props.toggles.push("model"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("side"),
    commands: {
      "thread.stop": () => void props.stops.push("stop"),
      "chat.find": () => void props.finds?.push("side"),
    },
    fallback: () => undefined,
  });
  return (
    <>
      <div data-preview-panel-mode="inline">
        <div data-side-chat-pane>
          <input aria-label="Side chat find" />
          <div tabIndex={0} aria-label="Side chat timeline">
            Conversation
          </div>
          <div ref={setComposerElement}>
            <textarea aria-label="Side chat composer" />
          </div>
        </div>
      </div>
      <textarea aria-label="Main composer" />
    </>
  );
}

it("runs a side chat's composer chords only from its composer, and never thread commands", async () => {
  const toggles: string[] = [];
  const stops: string[] = [];
  await using screen = await render(<SideChat toggles={toggles} stops={stops} />, options);

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}{/Control}");
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");

  expect(toggles).toEqual(["model"]);
  expect(stops).toEqual([]);
});

function PortalledPopup(props: { label: string; composerLayer?: boolean }) {
  return createPortal(
    <div {...(props.composerLayer ? composerFloatingLayerProps : undefined)}>
      <input aria-label={props.label} />
    </div>,
    document.body,
  );
}

it("routes shortcuts in portalled composer popups to the chat that opened them", async () => {
  const toggles: string[] = [];
  const finds: string[] = [];
  const stops: string[] = [];
  const findCloses: string[] = [];
  await using screen = await render(
    <>
      <Chat
        composerKeys={[]}
        toggles={toggles}
        finds={finds}
        stops={stops}
        findCloses={findCloses}
      />
      <SideChat toggles={toggles} stops={stops} finds={finds} />
      <PortalledPopup label="Composer popup" composerLayer />
      <PortalledPopup label="Non-composer popup" />
      {createPortal(<span tabIndex={0} data-base-ui-focus-guard="" />, document.body)}
    </>,
    options,
  );

  // Side chat owns portalled composer floating layers across Base UI focus-guard wraps.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  document.querySelector<HTMLElement>("[data-base-ui-focus-guard]")?.focus();
  await userEvent.click(screen.getByLabelText("Composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}f{/Control}{Escape}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model"]);
    expect(finds).toEqual(["side"]);
  });

  // Focusing the main chat hands composer popups back to the main chat.
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.click(screen.getByLabelText("Composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main"]);
    expect(finds).toEqual(["side", "main"]);
  });

  // Non-composer popups (no floating-layer attribute) still route to the main chat.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.click(screen.getByLabelText("Non-composer popup"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main"]);
    expect(finds).toEqual(["side", "main", "main"]);
  });

  // Blurring out of the side chat to document.body lets a main shortcut reclaim popup ownership.
  await userEvent.click(screen.getByLabelText("Side chat composer"));
  (document.activeElement as HTMLElement).blur();
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main", "main"]);
  });
  (screen.getByLabelText("Composer popup").element() as HTMLElement).focus();
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}f{/Control}");
  await vi.waitFor(() => {
    expect(toggles).toEqual(["model", "main", "main", "main", "main"]);
    expect(finds).toEqual(["side", "main", "main", "main"]);
    expect(stops).toEqual([]);
    expect(findCloses).toEqual([]);
  });
});

const ctrlAlt = (key: string, command: KeybindingCommand) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey: false, altKey: true, modKey: false },
});

// The main chat's window listener while focus sits in a side chat pane in its right panel.
function ChatWithSideChatPane(props: { ran: string[] }) {
  useChatShortcuts({
    enabled: true,
    keybindings: [
      ctrlAlt("b", "rightPanel.toggle"),
      ctrlAlt("k", "rightPanel.close"),
      ctrl("j", "terminal.toggle"),
      ctrl("x", "thread.stop", true),
    ],
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.ran.push(`typed ${key}`);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {
      "rightPanel.toggle": () => void props.ran.push("toggle"),
      "rightPanel.close": () => void props.ran.push("close"),
      "terminal.toggle": () => void props.ran.push("terminal"),
      "thread.stop": () => void props.ran.push("stop"),
    },
    fallback: () => undefined,
  });
  return (
    <div data-side-chat-pane>
      <div role="region" aria-label="Conversation" tabIndex={0}>
        A side chat message
      </div>
      <textarea aria-label="Message Side chat" />
    </div>
  );
}

it("runs right panel commands from inside a side chat pane, but not thread commands", async () => {
  const ran: string[] = [];
  await using screen = await render(<ChatWithSideChatPane ran={ran} />, options);

  await userEvent.click(screen.getByLabelText("Message Side chat"));
  await userEvent.keyboard("{Control>}{Alt>}BK{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
  await userEvent.click(screen.getByRole("region", { name: "Conversation" }));
  await userEvent.keyboard("{Control>}{Alt>}B{/Alt}{/Control}");
  await userEvent.keyboard("q");

  expect(ran).toEqual(["toggle", "close", "toggle"]);
});
