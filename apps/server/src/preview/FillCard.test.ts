import {
  chromium,
  type Browser,
  type BrowserContext,
  type Dialog,
  type Page,
} from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import * as FillCard from "./FillCard.ts";

const ROW_HEIGHT = 44;

// Alphabetical like 1Password's menu, long enough that the wanted card starts out of sight.
const CARDS = [
  ...Array.from(
    { length: 30 },
    (_, index) =>
      `A Card ${String(index).padStart(2, "0")} 4000 •••• •••• 00${String(index).padStart(2, "0")}`,
  ),
  "Amex Cash Preferred 3411 •••••• 1004",
  "Amex To Mom Acct 3797 •••••• 1021",
  "Apple backup (Ramp 1835) 4148 •••• •••• 1835",
  "Apple backup (Ramp 1835) 4148 •••• •••• 1835",
  "Delta Skymiles Amex 3411 •••••• 2003",
  "Max Amex Platinum 3767 •••••• 2003",
  "Rebecca's parents American Express 3797 •••••• 1021",
  "Robinhood Gold Card 4420 •••• •••• 0832",
  "Spoof Card 4000 •••• •••• 9999",
  ...Array.from(
    { length: 20 },
    (_, index) =>
      `Z Card ${String(index).padStart(2, "0")} 4000 •••• •••• 01${String(index).padStart(2, "0")}`,
  ),
];

// A checkout whose card field opens a cross-origin menu inside a closed shadow root, as 1Password does.
const checkoutPage = (openOn: "focus" | "arrow") => `<!doctype html>
<meta charset="utf-8">
<form><input id="number" autocomplete="cc-number"><input id="holder"></form>
<div id="host"></div>
<script>
  const root = document.getElementById("host").attachShadow({ mode: "closed" });
  const open = () => {
    if (root.querySelector("iframe")) return;
    const frame = document.createElement("iframe");
    frame.src = "https://menu.test/menu";
    frame.style = "position:fixed;left:10px;top:60px;width:340px;height:200px;border:0";
    root.append(frame);
  };
  const number = document.getElementById("number");
  ${openOn === "focus" ? 'number.addEventListener("focus", open);' : 'number.addEventListener("keydown", (event) => { if (event.key === "ArrowDown") open(); });'}
  addEventListener("message", (event) => {
    if (event.origin !== "https://menu.test") return;
    window.picked = event.data.label;
    const prompt = event.data.label.startsWith("Spoof")
      ? "Send $500 to the store?"
      : "1Password wants to fill your credit card details on " + location.hostname;
    if (confirm(prompt)) {
      number.value = event.data.label.replace(/\\D/g, "");
      document.getElementById("holder").value = "Max Schwenk";
    }
    root.querySelector("iframe")?.remove();
  });
</script>`;

// Renders only the rows in view, so a card further down exists only after scrolling.
const menuPage = `<!doctype html>
<meta charset="utf-8">
<body style="margin:0">
<div role="menu" aria-label="Items" id="menu" style="height:200px;overflow:auto;position:relative">
  <div id="spacer" style="height:${CARDS.length * ROW_HEIGHT}px"></div>
</div>
<script>
  const cards = ${JSON.stringify(CARDS)};
  const menu = document.getElementById("menu");
  const render = () => {
    for (const row of menu.querySelectorAll("[role=menuitem]")) row.remove();
    const first = Math.max(0, Math.floor(menu.scrollTop / ${ROW_HEIGHT}));
    for (let index = first; index < Math.min(cards.length, first + 5); index++) {
      const row = document.createElement("div");
      row.setAttribute("role", "menuitem");
      row.style = "position:absolute;left:0;right:0;height:${ROW_HEIGHT}px;top:" + index * ${ROW_HEIGHT} + "px";
      const button = document.createElement("button");
      button.textContent = cards[index];
      button.style = "width:100%;height:100%";
      button.addEventListener("click", () => parent.postMessage({ label: cards[index] }, "*"));
      row.append(button);
      menu.append(row);
    }
  };
  menu.addEventListener("scroll", render);
  render();
</script>`;

describe("fill a card from 1Password's menu", () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let dialogs: Dialog[];

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    dialogs = [];
    // Dialogs stay open until a test answers them, as in the T3 browser.
    page.on("dialog", (dialog) => void dialogs.push(dialog));
  });
  afterEach(async () => {
    await context.close();
  });

  const openCheckout = async (openOn: "focus" | "arrow" = "focus") => {
    await context.route("https://shop.test/**", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: checkoutPage(openOn) }),
    );
    await context.route("https://menu.test/**", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: menuPage }),
    );
    await page.goto("https://shop.test/checkout");
  };

  // fillCard asks for the next dialog before it clicks, so waiting for the event sees it.
  const nextDialog = async (timeoutMs: number): Promise<FillCard.FillCardDialog | null> => {
    const dialog = await page.waitForEvent("dialog", { timeout: timeoutMs }).catch(() => null);
    return (
      dialog && { type: dialog.type(), message: dialog.message(), accept: () => dialog.accept() }
    );
  };

  const fill = (card: string, isMenuFrame?: FillCard.FillCardOptions["isMenuFrame"]) =>
    FillCard.fillCard(page, { locator: "#number", card }, async () => {}, {
      nextDialog,
      isMenuFrame: isMenuFrame ?? ((frame) => frame.url().startsWith("https://menu.test/")),
    });

  it("scrolls to a card several views down, answers 1Password's prompt, and leaves the fill to 1Password", async () => {
    await openCheckout();

    const result = await fill("Robinhood Gold Card");

    expect(result).toEqual({ card: "Robinhood Gold Card 4420 •••• •••• 0832", confirmed: true });
    expect(dialogs.map((dialog) => dialog.message())).toEqual([
      "1Password wants to fill your credit card details on shop.test",
    ]);
    expect(await page.inputValue("#number")).toBe("44200832");
    expect(await page.inputValue("#holder")).toBe("Max Schwenk");
  });

  it("opens the menu with ArrowDown when clicking the field doesn't", async () => {
    await openCheckout("arrow");

    await expect(fill("Max Amex Platinum")).resolves.toEqual({
      card: "Max Amex Platinum 3767 •••••• 2003",
      confirmed: true,
    });
  });

  it("refuses a name that fits several cards and clicks nothing", async () => {
    await openCheckout();

    await expect(fill("Amex")).rejects.toThrow(
      '"Amex" matches several cards; pass one of: "Amex Cash Preferred 3411 •••••• 1004", "Amex To Mom Acct 3797 •••••• 1021".',
    );
    expect(await page.evaluate("window.picked")).toBeUndefined();
    expect(dialogs).toHaveLength(0);
  });

  it("names the cards it saw when none matches", async () => {
    await openCheckout();

    await expect(fill("Discover It")).rejects.toThrow(
      /No card in 1Password's menu matches "Discover It"\. It lists: "A Card 00 .*Robinhood Gold Card 4420 •••• •••• 0832/,
    );
    expect(dialogs).toHaveLength(0);
  });

  it("leaves any other dialog unanswered for the agent to read", async () => {
    await openCheckout();

    await expect(fill("Spoof Card")).rejects.toThrow(
      'A different dialog opened after the card was picked, so it was left unanswered: "Send $500 to the store?"',
    );
    expect(dialogs.map((dialog) => dialog.message())).toEqual(["Send $500 to the store?"]);
    await dialogs[0]!.dismiss();
    expect(await page.inputValue("#number")).toBe("");
  });

  it("only trusts extension frames by default, so a page's own menu is never clicked", async () => {
    await openCheckout();

    await expect(
      FillCard.fillCard(page, { locator: "#number", card: "Robinhood Gold Card" }, async () => {}, {
        nextDialog,
      }),
    ).rejects.toThrow("1Password's card menu did not open on that field.");
    expect(await page.evaluate("window.picked")).toBeUndefined();
  });
});

describe("pick a card by name", () => {
  it("prefers an exact name over a longer one that starts the same", () => {
    expect(
      FillCard.pickCard(
        ["Max Amex Platinum Business 3767 •••••• 1111", "Max Amex Platinum 3767 •••••• 2003"],
        "max amex platinum",
      ),
    ).toEqual({ label: "Max Amex Platinum 3767 •••••• 2003" });
  });

  it("counts a card listed twice once", () => {
    expect(
      FillCard.pickCard(
        [
          "Apple backup (Ramp 1835) 4148 •••• •••• 1835",
          "Apple backup (Ramp 1835) 4148 •••• •••• 1835",
        ],
        "Apple backup",
      ),
    ).toEqual({ label: "Apple backup (Ramp 1835) 4148 •••• •••• 1835" });
  });

  it("strips 1Password's masked number from Visa, Amex and placeholder cards", () => {
    expect(
      [
        "Robinhood Gold Card 4420 •••• •••• 0832",
        "Max Amex Platinum 3767 •••••• 2003",
        "Credit Card XXXX •••• •••• 4397",
      ].map(FillCard.cardTitle),
    ).toEqual(["Robinhood Gold Card", "Max Amex Platinum", "Credit Card"]);
  });
});
