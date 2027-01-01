// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- Playwright callbacks run outside the Effect runtime.

import type { PreviewAutomationFillCardInput } from "@t3tools/contracts/previewAutomation";
import * as Function from "effect/Function";
import type { Frame, Locator, Page } from "playwright-core";
import {
  click,
  EXTENSION_FRAME,
  type PointerReporter,
  ServerBrowserOperationError,
} from "./ServerBrowserPage.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
// Clicking a card field opens 1Password's menu; ArrowDown opens it when the click didn't.
const MENU_APPEAR_MS = 1_500;
// A picked card either raises the fill prompt or closes the menu within this window.
const PICK_SETTLE_MS = 1_500;
const POLL_MS = 50;
// About 60 cards at four or five a view is 15 steps; the cap only stops a list that never ends.
const MAX_SCROLL_STEPS = 200;
const MAX_LISTED_NAMES = 40;

/** What 1Password asks before it fills a card into a payment frame on `hostname`. */
const fillPrompt = (hostname: string) =>
  `1Password wants to fill your credit card details on ${hostname}`;

export interface FillCardDialog {
  readonly type: string;
  readonly message: string;
  readonly accept: () => Promise<void>;
}

export interface FillCardOptions {
  /** The next browser dialog to open after this call, or null if none opens in time. */
  readonly nextDialog: (timeoutMs: number) => Promise<FillCardDialog | null>;
  /**
   * Frames that can hold 1Password's menu. Only extension frames by default, so page content
   * cannot pose as the menu.
   */
  readonly isMenuFrame?: (frame: Frame) => boolean;
}

// 1Password follows a card's name with its masked number: "4420 •••• •••• 0832", "3767 •••••• 2003".
const MASKED_NUMBER = /\s+[\dX]{4}(?:\s+•+)+\s+\d{4}$/u;

/** A menu item's card name, without the masked number 1Password appends. */
export const cardTitle = (label: string) => label.replace(MASKED_NUMBER, "").trim();

export type CardPick =
  | { readonly label: string }
  | { readonly missing: true }
  | { readonly ambiguous: ReadonlyArray<string> };

/**
 * An exact name wins; otherwise the one item whose name starts with `card`. Repeated labels are
 * the same card listed twice (name and masked number match), so they count once.
 */
export const pickCard = (labels: ReadonlyArray<string>, card: string): CardPick => {
  const wanted = card.trim().toLowerCase();
  const unique = [...new Set(labels)];
  const exact = unique.filter(
    (label) => label.toLowerCase() === wanted || cardTitle(label).toLowerCase() === wanted,
  );
  const candidates =
    exact.length > 0 ? exact : unique.filter((label) => label.toLowerCase().startsWith(wanted));
  if (candidates.length === 1) return { label: candidates[0]! };
  return candidates.length === 0 ? { missing: true } : { ambiguous: candidates };
};

const failure = (message: string) =>
  new ServerBrowserOperationError({ tag: "PreviewAutomationExecutionError", message });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const findMenu = async (
  page: Page,
  isMenuFrame: (frame: Frame) => boolean,
  timeoutMs: number,
): Promise<Locator | null> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const frame of page.frames()) {
      if (!isMenuFrame(frame)) continue;
      const menu = frame.getByRole("menu", { name: "Items" });
      if (await menu.isVisible().catch(() => false)) return menu;
    }
    if (Date.now() >= deadline) return null;
    await sleep(POLL_MS);
  }
};

const BUTTON_NAME = /^\s*- button "((?:[^"\\]|\\.)*)"/gm;

const shownLabels = async (menu: Locator, timeout: number) => {
  const tree = await menu.ariaSnapshot({ timeout });
  return [...tree.matchAll(BUTTON_NAME)].map((match) => JSON.parse(`"${match[1]}"`) as string);
};

// Rows in the page-side copy of a scroll container; the server compiles without DOM types.
interface ScrollBox {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly parentElement: ScrollBox | null;
  querySelectorAll(selector: string): ArrayLike<ScrollBox>;
}

// The menu draws rows for a new position after its scroll event; reading sooner sees the old rows.
const REDRAW_MS = 60;

/** Scrolls the list holding the menu's rows; false once it can't move further. */
const scrollMenu = (menu: Locator, to: "top" | "next", timeout: number) =>
  menu.evaluate(
    async (element: ScrollBox, [step, redrawMs]: readonly ["top" | "next", number]) => {
      const redrawn = () => new Promise<void>((resolve) => setTimeout(resolve, redrawMs));
      const ancestors: ScrollBox[] = [];
      for (let node = element.parentElement; node; node = node.parentElement) ancestors.push(node);
      for (const node of [element, ...Array.from(element.querySelectorAll("*")), ...ancestors]) {
        if (node.scrollHeight <= node.clientHeight + 1) continue;
        const before = node.scrollTop;
        node.scrollTop =
          step === "top" ? 0 : before + Math.max(1, Math.floor(node.clientHeight * 0.8));
        if (node.scrollTop !== before) {
          await redrawn();
          return true;
        }
        if (step === "top" || node.scrollTop + node.clientHeight >= node.scrollHeight - 1) {
          return false;
        }
      }
      return false;
    },
    [to, REDRAW_MS] as const,
    { timeout },
  );

/** Every label in the menu, read view by view because 1Password renders only the rows in sight. */
const allLabels = async (menu: Locator, remaining: () => number) => {
  await scrollMenu(menu, "top", remaining());
  const labels: string[] = [];
  for (let step = 0; step < MAX_SCROLL_STEPS; step++) {
    labels.push(...(await shownLabels(menu, remaining())));
    if (!(await scrollMenu(menu, "next", remaining()))) break;
  }
  return labels;
};

/** Scrolls from the top until the item is rendered. */
const revealItem = async (menu: Locator, label: string, remaining: () => number) => {
  await scrollMenu(menu, "top", remaining());
  const item = menu.getByRole("button", { name: label, exact: true }).first();
  for (let step = 0; step < MAX_SCROLL_STEPS; step++) {
    if ((await item.count()) > 0) return item;
    if (!(await scrollMenu(menu, "next", remaining()))) break;
  }
  return null;
};

const listed = (labels: ReadonlyArray<string>) => {
  const unique = [...new Set(labels)];
  const shown = unique.slice(0, MAX_LISTED_NAMES).map((label) => JSON.stringify(label));
  return unique.length > MAX_LISTED_NAMES
    ? `${shown.join(", ")} and ${unique.length - MAX_LISTED_NAMES} more`
    : shown.join(", ");
};

/** Resolves when the menu is gone (the card was taken) or the time is up. */
const menuClosed = async (menu: Locator, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await menu.isVisible().catch(() => false))) return true;
    await sleep(POLL_MS);
  }
  return false;
};

/**
 * Picks a saved card from 1Password's inline menu and answers its fill prompt for this site.
 * Card details never pass through here: 1Password fills the fields itself, and the result
 * names only the menu item, whose number 1Password already masks.
 */
export const fillCard = async (
  page: Page,
  input: PreviewAutomationFillCardInput,
  pointer: PointerReporter | undefined,
  options: FillCardOptions,
) => {
  const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const remaining = () => Math.max(1, deadline - Date.now());
  const isMenuFrame =
    options.isMenuFrame ?? ((frame: Frame) => frame.url().startsWith(EXTENSION_FRAME));

  const { card: _card, ...field } = input;
  await click(page, { ...field, timeoutMs: remaining() }, pointer);
  let menu = await findMenu(page, isMenuFrame, Math.min(MENU_APPEAR_MS, remaining()));
  if (menu === null) {
    await page.keyboard.press("ArrowDown");
    menu = await findMenu(page, isMenuFrame, Math.min(MENU_APPEAR_MS, remaining()));
  }
  if (menu === null) {
    throw failure(
      "1Password's card menu did not open on that field. Target the card number or cardholder name field, and check that 1Password is unlocked.",
    );
  }

  const labels = await allLabels(menu, remaining);
  const pick = pickCard(labels, input.card);
  if ("missing" in pick) {
    throw failure(
      `No card in 1Password's menu matches ${JSON.stringify(input.card)}. It lists: ${listed(labels)}.`,
    );
  }
  if ("ambiguous" in pick) {
    throw failure(
      `${JSON.stringify(input.card)} matches several cards; pass one of: ${listed(pick.ambiguous)}.`,
    );
  }

  const item = await revealItem(menu, pick.label, remaining);
  if (item === null) {
    throw failure(
      `${JSON.stringify(pick.label)} left 1Password's menu while the tool scrolled to it. Try again.`,
    );
  }
  let dialog: FillCardDialog | null = null;
  let taken = false;
  // Some hosts take the item's click, others only a click at its position (IKEA, 2026-12-04).
  for (const byPosition of [false, true]) {
    // Never click a position once the menu is gone: the page underneath would take the click.
    if (!(await menu.isVisible().catch(() => false)) || (await item.count()) === 0) break;
    await item.scrollIntoViewIfNeeded({ timeout: remaining() });
    const box = await item.boundingBox({ timeout: remaining() });
    if (box === null) break;
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await pointer?.(point, "click");
    const prompted = options.nextDialog(PICK_SETTLE_MS);
    const clicked = byPosition
      ? page.mouse.click(point.x, point.y)
      : item.click({ timeout: remaining(), noWaitAfter: true });
    // A click that opens a dialog does not settle until the dialog is answered.
    void clicked.catch(Function.constVoid);
    const first = await Promise.race([
      prompted,
      menuClosed(menu, PICK_SETTLE_MS).then(() => undefined),
    ]);
    dialog = first ?? (await prompted);
    taken = dialog !== null || !(await menu.isVisible().catch(() => false));
    if (taken) break;
  }
  if (!taken) {
    throw failure(
      `Picked ${JSON.stringify(pick.label)}, but 1Password neither asked to fill nor closed its menu. Check the page before trying again.`,
    );
  }

  if (dialog !== null) {
    const expected = fillPrompt(new URL(page.url()).hostname);
    if (dialog.type !== "confirm" || dialog.message !== expected) {
      throw failure(
        `A different dialog opened after the card was picked, so it was left unanswered: ${JSON.stringify(dialog.message.slice(0, 300))}. Read preview_status and answer it with preview_dialog.`,
      );
    }
    await dialog.accept();
  }
  return { card: pick.label, confirmed: dialog !== null };
};
