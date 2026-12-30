import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import * as NodeEvents from "node:events";
import * as NodeVM from "node:vm";

import * as ServerBrowserPage from "./ServerBrowserPage.ts";
import { SessionControl } from "./SessionControl.ts";

describe("snapshot deadline diagnostics", () => {
  const never = () => new Promise<never>(() => {});
  const stalledSnapshot = async (options: {
    readonly stalled?: "metrics";
    readonly page?: Partial<Record<keyof Page, unknown>>;
    readonly advanceMs: number;
  }) => {
    vi.useFakeTimers();
    try {
      // Snapshots list extension frames by url, so each stub frame needs one.
      const frame = { url: () => "about:blank" };
      const page = {
        viewportSize: () => ({ width: 1280, height: 800 }),
        mainFrame: () => frame,
        frames: () => [frame],
        on: () => {},
        evaluate: async () => ({
          url: "about:blank",
          title: "",
          loading: false,
          visibleText: "",
        }),
        ariaSnapshot: async () => "",
        ...options.page,
      } as unknown as Page;
      const cdp = {
        send: async (method: string) => {
          if (options.stalled === "metrics") return never();
          if (method === "Page.captureScreenshot") return { data: "" };
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
          if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
          if (method === "Runtime.evaluate") return { result: { value: [] } };
          throw new Error(`Unexpected command: ${method}`);
        },
      } as unknown as CDPSession;
      const captured = ServerBrowserPage.snapshot({
        page,
        cdp,
        includeImage: true,
        renderScale: options.stalled === "metrics" ? "display" : 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(options.advanceMs);
      return await captured;
    } finally {
      vi.useRealTimers();
    }
  };

  it("identifies a stalled metrics read", async () => {
    expect(await stalledSnapshot({ stalled: "metrics", advanceMs: 10_000 })).toMatchObject({
      tag: "PreviewAutomationTimeoutError",
      detail: { timeoutMs: 10_000, pendingStages: ["metrics"] },
    });
  });
});

describe("server browser capture deadlines", () => {
  it("releases control after an unanswered capture and ignores its late reply", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const captured = Promise.withResolvers<{ data: string }>();
      const send = vi.fn(async (method: string) =>
        method === "Page.captureScreenshot"
          ? captured.promise
          : { result: { value: "still responsive" } },
      );
      const cdp = { send } as unknown as CDPSession;
      const control = new SessionControl("agent");
      let outcome: unknown;
      const capture = control
        .agent("agent", () => ServerBrowserPage.captureViewport(cdp, { format: "png" }))
        .catch((cause: unknown) => {
          outcome = cause;
        });
      const evaluation = control.agent("agent", () =>
        ServerBrowserPage.evaluate(
          new NodeEvents.EventEmitter() as unknown as Page,
          cdp,
          { expression: "document.title" },
          1_000,
        ),
      );

      await vi.advanceTimersByTimeAsync(3_000);
      expect(outcome).toMatchObject({
        tag: "PreviewAutomationExecutionError",
        message: expect.stringContaining("not producing screenshot frames"),
      });
      await capture;
      expect(await evaluation).toBe("still responsive");
      expect(vi.getTimerCount()).toBe(0);

      captured.resolve({ data: "late-frame" });
      await captured.promise;
      expect(outcome).toBeInstanceOf(ServerBrowserPage.ServerBrowserOperationError);
      expect(send.mock.calls.map(([method]) => method)).toEqual([
        "Page.captureScreenshot",
        "Runtime.evaluate",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("labels extension UI with page boxes, drops what its frame clips, and never shows its field values, codes or generated passwords", () => {
  // Playwright's tree of a 1Password-shaped panel, with its boxes relative to the frame.
  const frameTree = [
    '- dialog "Sign in with 1Password" [ref=f1e2] [box=0,0,360,63]:',
    "  - text: Cloudflare · max.schwenk@owner.com",
    '  - button "Sign in" [ref=f1e3] [box=236,0,57,21]',
    '  - textbox "Password" [ref=f1e6] [box=153,21,153,21]: hunter2-secret',
    '  - textbox "One-time code" [ref=f1e8] [box=64,42,153,21]: "482913"',
    "  - text: Current code 482 913",
    '  - button "Use suggested password xK7#mP2$qL9!vR4" [ref=f1e9]',
    "  - listbox [ref=f1e10] [box=8,130,340,96]:",
    '    - option "Cloudflare — gm@owner.com" [ref=f1e11] [box=8,130,340,48]',
    "    - text: below the frame",
    '  - button "Other logins" [ref=f1e12] [box=120,90,100,24]',
  ].join("\n");
  expect(
    ServerBrowserPage.extensionTree("1Password", frameTree, {
      x: 460,
      y: 8,
      width: 360,
      height: 120,
    }),
  ).toBe(
    [
      '- extension "1Password" [box=460,8,360,120]:',
      '  - dialog "Sign in with 1Password" [ref=f1e2] [box=460,8,360,63]:',
      "    - text: Cloudflare · max.schwenk@owner.com",
      '    - button "Sign in" [ref=f1e3] [box=696,8,57,21]',
      '    - textbox "Password" [ref=f1e6] [box=613,29,153,21]',
      '    - textbox "One-time code" [ref=f1e8] [box=524,50,153,21]',
      "    - text: Current code ••••••••",
      '    - button "Use suggested password ••••••••" [ref=f1e9]',
      '    - button "Other logins" [ref=f1e12] [box=580,98,100,24]',
    ].join("\n"),
  );
});

it("reads a page without its layout wrappers or separators, keeping landmarks, states and refs", () => {
  const tree = [
    "- navigation [ref=e1] [box=0,0,800,20]:",
    "  - table [ref=e2] [box=0,0,800,20]:",
    "    - rowgroup [ref=e3] [box=0,0,800,20]:",
    "      - row [ref=e4] [box=0,0,800,20]:",
    '        - cell "1." [ref=e5] [box=0,0,20,20]',
    "        - cell [ref=e6] [box=20,0,700,20]:",
    '          - link "Story" [ref=e7] [cursor=pointer] [box=20,0,40,20]:',
    "            - /url: https://example.com/story",
    "          - text: (",
    '          - text: "|"',
    "          - text: 12 points",
    "          - text: $",
    '          - text: "—"',
    '          - text: "%"',
    '          - generic "posted 2026-11-27" [ref=e8] [box=70,0,60,20]',
    "          - generic [ref=e9] [cursor=pointer] [box=140,0,30,20]:",
    "            - text: hide",
    "      - row [ref=e10] [box=0,20,800,5]",
    "  - checkbox [checked] [ref=e11] [box=0,30,10,10]",
    "  - group [expanded] [ref=e12] [box=0,40,10,10]",
  ].join("\n");
  expect(ServerBrowserPage.leanTree(tree)).toBe(
    [
      "- navigation [ref=e1] [box=0,0,800,20]:",
      '  - cell "1." [ref=e5] [box=0,0,20,20]',
      '  - link "Story" [ref=e7] [box=20,0,40,20]:',
      "    - /url: https://example.com/story",
      "  - text: 12 points",
      "  - text: $",
      '  - text: "%"',
      '  - generic "posted 2026-11-27" [ref=e8] [box=70,0,60,20]',
      "  - generic [ref=e9] [cursor=pointer] [box=140,0,30,20]:",
      "    - text: hide",
      "  - checkbox [checked] [ref=e11] [box=0,30,10,10]",
      "  - group [expanded] [ref=e12] [box=0,40,10,10]",
    ].join("\n"),
  );
});

describe("server browser element refs", () => {
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let cdp: CDPSession;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext();
    page = await context.newPage();
    cdp = await context.newCDPSession(page);
  });
  afterEach(async () => {
    await context.close();
  });

  const takeSnapshot = (includeImage = false, renderScale: number | "display" = 1) =>
    ServerBrowserPage.snapshot({
      page,
      cdp,
      includeImage,
      renderScale,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    });
  const locators = (tree: unknown) => {
    expect(typeof tree).toBe("string");
    return Array.from(
      String(tree).matchAll(/\[ref=([^\]]+)\]/g),
      (match) => `aria-ref=${match[1]}`,
    );
  };
  const buttonLocator = (tree: unknown, name: string) => {
    const line = String(tree)
      .split("\n")
      .find((line) => line.includes(`button "${name}"`));
    const locator = locators(line)[0];
    expect(locator).toBeDefined();
    return locator!;
  };
  const repeatedRows = `<ul>${Array.from({ length: 5 }, (_, i) => `<li>row ${i + 1}<button data-testid="delete-row" onclick="this.parentElement.remove()">delete</button></li>`).join("")}</ul>`;

  it.each([1, "display"] as const)(
    "captures PNGs only on request and keeps text-only refs usable (renderScale=%s)",
    async (renderScale) => {
      await page.setContent("<button onclick=\"this.textContent='saved'\">save</button>");
      using send = vi.spyOn(cdp, "send");
      const text = await takeSnapshot(false, renderScale);
      expect(text).not.toHaveProperty("screenshot");
      expect(send.mock.calls.map(([method]) => method)).not.toContain("Page.captureScreenshot");
      expect(send.mock.calls.map(([method]) => method)).not.toContain("Page.getLayoutMetrics");
      await ServerBrowserPage.click(page, {
        locator: buttonLocator(text.accessibilityTree, "save"),
      });
      expect(await page.locator("button").textContent()).toBe("saved");

      const image = await takeSnapshot(true, renderScale);
      expect(image.screenshot).toMatchObject({ mimeType: "image/png", width: 1280, height: 720 });
      expect(Buffer.from(image.screenshot!.data, "base64").subarray(0, 8)).toEqual(
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      );
      expect(image.accessibilityTree).toContain('button "saved"');
    },
  );

  const observe = (baselineId?: string, caller = "agent-a") =>
    ServerBrowserPage.observe(
      {
        page,
        cdp,
        includeImage: false,
        renderScale: 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      },
      caller,
      baselineId,
    );

  it("drops pixel boxes and zero-area elements from compact observations", async () => {
    await page.setContent(
      '<button>open</button><div role="alert" style="position:absolute;width:1px;height:1px;overflow:hidden">loading…</div>',
    );
    const view = await ServerBrowserPage.observe(
      {
        page,
        cdp,
        includeImage: false,
        renderScale: 1,
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      },
      "agent-compact",
      undefined,
      16_000,
      true,
    );
    if (view.mode !== "full") throw new Error("Expected a full observation");
    expect(view.tree).toContain('button "open"');
    expect(view.tree).not.toContain("loading");
    expect(view.tree).not.toContain("[box=");
  });

  it("fits a long table-laid-out list in one default read, with refs that still click", async () => {
    const stories = Array.from(
      { length: 30 },
      (_, i) =>
        `<tr><td>${i + 1}.</td><td><a href="vote?id=${i}">upvote</a></td><td><a href="https://example.com/${i}">Story number ${i + 1}</a> (<a href="from?site=example.com">example.com</a>)</td></tr>` +
        `<tr><td></td><td></td><td>${100 + i} points by <a href="user?id=u${i}">user${i}</a> | <a href="item?id=${i}" onclick="document.title='opened ${i + 1}';return false">${i} comments</a></td></tr><tr style="height:5px"></tr>`,
    ).join("");
    await page.setContent(`<table><tr><td><table>${stories}</table></td></tr></table>`);
    const view = await observe();
    if (view.mode !== "full") throw new Error("Expected a full observation");
    expect(view.truncated).toBe(false);
    expect(view.tree).not.toMatch(/^\s*- (?:row|cell|rowgroup|table) \[/m);
    const last = /link "29 comments" \[ref=([^\]]+)\]/.exec(view.tree)?.[1];
    if (!last) throw new Error("The last story is missing from the read");
    await ServerBrowserPage.click(page, { locator: `aria-ref=${view.refPrefix}${last}` });
    expect(await page.title()).toBe("opened 30");
  });

  it("returns reconstructable changes with fresh refs and a full view after takeover", async () => {
    await page.setContent(repeatedRows);
    const first = await observe();
    expect(first.mode).toBe("full");
    if (first.mode !== "full") throw new Error("Expected initial full observation");
    await page
      .locator("li")
      .last()
      .evaluate((element) => {
        element.firstChild!.textContent = "changed";
      });
    const next = await observe(first.revision);
    expect(next.mode).toBe("delta");
    if (next.mode !== "delta") throw new Error("Expected delta");
    const lines = first.tree.split("\n");
    lines.splice(next.patch.startLine, next.patch.deleteCount, ...next.patch.lines);
    expect(lines.join("\n")).toContain("changed");
    const ref = /\[ref=([^\]]+)\]/.exec(first.tree)![1];
    await expect(
      ServerBrowserPage.click(page, { locator: `aria-ref=${first.refPrefix}${ref}` }),
    ).rejects.toThrow("stale");
    const buttonRef = /button "delete" \[ref=([^\]]+)\]/.exec(lines.join("\n"))![1];
    await ServerBrowserPage.click(page, { locator: `aria-ref=${next.refPrefix}${buttonRef}` });
    expect(await page.locator("li").count()).toBe(4);
    ServerBrowserPage.invalidateRefs(page);
    expect((await observe(next.revision)).mode).toBe("full");
  });

  it("requires the caller's explicit current baseline and resets across navigation", async () => {
    await page.setContent(repeatedRows);
    const first = await observe();
    expect((await observe(first.revision, "agent-b")).mode).toBe("full");
    expect((await observe()).mode).toBe("full");
    expect((await observe(first.revision)).mode).toBe("full");
    const current = await observe();
    await page.goto("data:text/html,<button>new document</button>");
    expect((await observe(current.revision)).mode).toBe("full");
  });

  const readQuietTracker = async () => {
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "t3-observation-readiness",
    });
    const { result } = await cdp.send("Runtime.evaluate", {
      contextId: executionContextId,
      returnByValue: true,
      expression: `(() => {
        const tracker = globalThis.__t3ObservationReadiness;
        return tracker
          ? {
              stopped: tracker.stopped,
              createdAt: tracker.createdAt,
              quietSince: tracker.quietSince,
              href: tracker.href,
            }
          : null;
      })()`,
    });
    return result.value as {
      readonly stopped: boolean;
      readonly createdAt: number;
      readonly quietSince: number | null;
      readonly href: string;
    } | null;
  };

  it("bounds readiness on a changing page and reports quiet after mutations stop", async () => {
    await page.setContent(`<p>loading</p><script>
      let count = 0;
      window.changes = setInterval(() => document.querySelector('p').textContent = String(++count), 20);
    </script>`);
    const busy = await observe();
    expect(busy.readiness).toBe("budget_exhausted");
    expect(await readQuietTracker()).toBeNull();
    await page.evaluate(
      "clearInterval(window.changes); document.querySelector('p').textContent = 'ready'",
    );
    const ready = await observe();
    expect(ready.readiness).toBe("dom_quiet");
    expect(ready.mode === "full" && ready.tree).toContain("ready");
  });

  it("waits past an 80ms post-click mutation after both agent clicks and direct user input", async () => {
    await page.setContent(`
      <p id="status">old</p>
      <button id="agent" onclick="setTimeout(() => document.querySelector('#status').textContent = 'agent-updated', 80)">Agent</button>
      <button id="user" onclick="setTimeout(() => document.querySelector('#status').textContent = 'user-updated', 80)">User</button>
    `);
    const initial = await observe();
    expect(initial.readiness).toBe("dom_quiet");
    if (initial.mode !== "full") throw new Error("Expected initial full observation");
    expect(initial.tree).toContain("old");

    const agentRef = /button "Agent" \[ref=([^\]]+)\]/.exec(initial.tree)?.[1];
    if (!agentRef) throw new Error("Missing Agent button ref");
    await ServerBrowserPage.click(page, { locator: `aria-ref=${initial.refPrefix}${agentRef}` });
    const afterAgent = await observe();
    expect(afterAgent.readiness).toBe("dom_quiet");
    if (afterAgent.mode !== "full") throw new Error("Expected full observation after agent click");
    expect(afterAgent.tree).toContain("agent-updated");

    // Direct Playwright click simulates user intervention outside ServerBrowserPage.click.
    await page.locator("#user").click();
    const afterUser = await observe();
    expect(afterUser.readiness).toBe("dom_quiet");
    if (afterUser.mode !== "full") throw new Error("Expected full observation after user click");
    expect(afterUser.tree).toContain("user-updated");
  });

  it("reuses bounded quiet across same-document reads and resets on mutations, URL or document replacement, and expiry", async () => {
    await page.route("http://quiet.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: route.request().url().endsWith("/next")
          ? "<button>navigated</button>"
          : "<p>initial</p><button>go</button>",
      }),
    );
    await page.goto("http://quiet.test/start");

    const first = await observe();
    if (first.mode !== "full") throw new Error("Expected initial full observation");
    const tracker1 = await readQuietTracker();
    expect(tracker1).toMatchObject({ stopped: false, href: "http://quiet.test/start" });

    const second = await observe();
    if (second.mode !== "full") throw new Error("Expected second full observation");
    const tracker2 = await readQuietTracker();
    expect(tracker2?.createdAt).toBe(tracker1?.createdAt);
    expect(second.revision).not.toBe(first.revision);
    const oldRef = /button "go" \[ref=([^\]]+)\]/.exec(first.tree)?.[1];
    if (!oldRef) throw new Error("Missing go button ref");
    await expect(
      ServerBrowserPage.click(page, { locator: `aria-ref=${first.refPrefix}${oldRef}` }),
    ).rejects.toThrow("stale");

    await page.evaluate("document.querySelector('p').textContent = 'mutated'");
    const trackerAfterMutation = await readQuietTracker();
    expect(trackerAfterMutation?.quietSince).toBeGreaterThan(tracker1!.quietSince!);
    const third = await observe();
    expect(third.mode === "full" && third.tree).toContain("mutated");

    await page.evaluate("history.pushState({}, '', '/step-2')");
    const fourth = await observe();
    expect(fourth.url).toBe("http://quiet.test/step-2");
    const trackerAfterUrl = await readQuietTracker();
    expect(trackerAfterUrl?.href).toBe("http://quiet.test/step-2");
    expect(trackerAfterUrl?.quietSince).toBeGreaterThan(trackerAfterMutation!.quietSince!);

    await page.evaluate(
      "document.open(); document.write('<button>rewritten</button>'); document.close();",
    );
    const fifth = await observe();
    expect(fifth.mode === "full" && fifth.tree).toContain('button "rewritten"');
    const trackerAfterRewrite = await readQuietTracker();
    expect(trackerAfterRewrite?.createdAt).not.toBe(trackerAfterUrl?.createdAt);

    await page.goto("http://quiet.test/next");
    const sixth = await observe();
    expect(sixth.mode === "full" && sixth.tree).toContain('button "navigated"');
    expect(await readQuietTracker()).not.toBeNull();

    expect(await ServerBrowserPage.waitForQuiet(page, cdp, { ttlMs: 50 })).toBe("dom_quiet");
    await expect.poll(readQuietTracker).toBeNull();
  });

  it("bounds the emitted baseline without leaking password values", async () => {
    await page.setContent(
      `<input type="password" value="private-value"><p>${"😀".repeat(6000)}</p><button>save</button>`,
    );
    const first = await observe();
    expect(first.mode).toBe("full");
    if (first.mode !== "full") throw new Error("Expected full observation");
    expect(Buffer.byteLength(first.tree)).toBeLessThanOrEqual(16_000);
    expect(first.truncated).toBe(true);
    expect(JSON.stringify(first)).not.toContain("private-value");
  });

  it("clicks the fifth repeated delete control without touching row one", async () => {
    await page.setContent(repeatedRows);
    const result = await takeSnapshot();
    const buttons = String(result.accessibilityTree)
      .split("\n")
      .filter((line) => line.includes('button "delete"'));
    expect(buttons).toHaveLength(5);
    await ServerBrowserPage.click(page, { locator: locators(buttons[4])[0]!, timeoutMs: 1_000 });
    expect(await page.locator("li").allTextContents()).toEqual([
      "row 1delete",
      "row 2delete",
      "row 3delete",
      "row 4delete",
    ]);
  });

  it("returns from a click once it opens a dialog", async () => {
    await page.setContent(
      `<button onclick="document.body.dataset.answer = String(confirm('sure?'))">Confirm</button>`,
    );
    const dialog = new Promise<import("playwright-core").Dialog>((resolve) =>
      page.once("dialog", resolve),
    );
    await ServerBrowserPage.click(page, {
      locator: buttonLocator((await takeSnapshot()).accessibilityTree, "Confirm"),
      timeoutMs: 1_000,
    });
    await (await dialog).accept();
    await expect.poll(() => page.locator("body").getAttribute("data-answer")).toBe("true");
  });

  it("rejects ambiguous CSS controls without clicking any row", async () => {
    await page.setContent(repeatedRows);
    await expect(
      ServerBrowserPage.click(page, {
        selector: 'button[data-testid="delete-row"]',
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/strict mode violation/);
    expect(await page.locator("li").count()).toBe(5);
  });

  it("does not retarget a removed ref to a replacement node", async () => {
    await page.setContent("<button onclick=\"this.textContent='clicked'\">original</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "original");
    await page.setContent("<button onclick=\"this.textContent='clicked'\">replacement</button>");
    await expect(ServerBrowserPage.click(page, { locator, timeoutMs: 100 })).rejects.toThrow();
    expect(await page.locator("button").textContent()).toBe("replacement");
  });

  it("targets iframe input refs and preserves the parent form", async () => {
    await page.setContent(
      '<input aria-label="parent"><iframe srcdoc="<input aria-label=child>"></iframe>',
    );
    await page.frameLocator("iframe").getByRole("textbox").waitFor();
    const result = await takeSnapshot();
    const line = String(result.accessibilityTree)
      .split("\n")
      .find((line) => line.includes('textbox "child"'));
    const locator = locators(line)[0]!;
    await ServerBrowserPage.type(page, { locator, text: "inside iframe", clear: true });
    expect(await page.frameLocator("iframe").getByRole("textbox").inputValue()).toBe(
      "inside iframe",
    );
    expect(await page.getByRole("textbox", { name: "parent" }).inputValue()).toBe("");

    // Non-US characters use insertText, so there is no keyup to wait for after input.
    await page
      .frameLocator("iframe")
      .getByRole("textbox")
      .evaluate((field) =>
        field.setAttribute("oninput", "parent.document.querySelector('input').focus()"),
      );
    await expect(ServerBrowserPage.type(page, { locator, text: "📖draft" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
    });
    expect(await page.frameLocator("iframe").getByRole("textbox").inputValue()).toBe(
      "inside iframe📖",
    );
    expect(await page.getByRole("textbox", { name: "parent" }).inputValue()).toBe("");
  });

  it("reports iframe element boxes where a click by coordinates reaches them", async () => {
    await page.setContent(
      `<body style="margin:0"><header style="height:48px"></header>
      <iframe style="border:0" srcdoc="<body style='margin:0'><button onclick='top.hit=1'>Save</button>"></iframe>`,
    );
    await page.frameLocator("iframe").getByRole("button").waitFor();
    const { accessibilityTree } = await takeSnapshot();
    const box = /button "Save".*\[box=([^\]]+)\]/.exec(String(accessibilityTree))?.[1];
    const [x, y, width, height] = box!.split(",").map(Number) as [number, number, number, number];
    await ServerBrowserPage.click(page, { x: x + width / 2, y: y + height / 2 });
    expect(await page.evaluate("window.hit")).toBe(1);
  });

  it("types into a cross-site iframe editor after a click and through its paragraph, not after it loses focus", async () => {
    await page.route("http://widget.example/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<div role=textbox aria-label=Ask contenteditable><p><br></p></div><output></output>
          <script>document.querySelector("div").onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();document.querySelector("output").textContent=e.target.innerText.trim()}}</script>`,
      }),
    );
    await page.route("http://parent.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<iframe src="http://widget.example/"></iframe>',
      }),
    );
    await page.goto("http://parent.test/");
    const widget = page.frameLocator("iframe");
    await widget.getByRole("textbox").waitFor();
    const tree = String((await takeSnapshot()).accessibilityTree).split("\n");
    const paragraph = locators(tree.find((line) => line.includes("paragraph")))[0]!;

    await widget.locator("p").click();
    await ServerBrowserPage.type(page, { text: "hello" });
    await ServerBrowserPage.type(page, { locator: paragraph, text: " world" });
    await ServerBrowserPage.press(page, { key: "Enter" });
    expect(await widget.locator("output").textContent()).toBe("hello world");

    // Once the frame loses focus, typing without a target must not reach back into it.
    await page.locator("iframe").blur();
    await expect(ServerBrowserPage.type(page, { text: "!" })).rejects.toThrow(
      "not an enabled text field",
    );
  });

  it("fills date and time fields from the dates agents type, and refuses a date it would have to guess", async () => {
    await page.setContent(`
      <label>Arrival <input id="date" type="date"></label>
      <label>Start <input id="time" type="time"></label>
      <p id="events"></p>
      <script>
        for (const kind of ["input", "change"])
          date.addEventListener(kind, () => (events.textContent += kind + ":" + date.value + " "));
      </script>`);
    const tree = String((await takeSnapshot()).accessibilityTree);
    const arrival = locators(tree.split("\n").find((line) => line.includes('"Arrival"')))[0]!;

    await ServerBrowserPage.type(page, { locator: arrival, text: "12/15/2026" });
    expect(await page.locator("#date").inputValue()).toBe("2026-12-15");
    expect(await page.locator("#events").textContent()).toBe("input:2026-12-15 change:2026-12-15 ");

    await ServerBrowserPage.type(page, { locator: arrival, text: "January 3, 2027", clear: true });
    expect(await page.locator("#date").inputValue()).toBe("2027-01-03");

    // 03/04 is March 4 or April 3 depending on the reader.
    await expect(
      ServerBrowserPage.type(page, { locator: arrival, text: "03/04/2027" }),
    ).rejects.toMatchObject({
      tag: "PreviewAutomationTargetNotEditableError",
      message: expect.stringContaining("YYYY-MM-DD"),
    });
    expect(await page.locator("#date").inputValue()).toBe("2027-01-03");

    await page.locator("#time").focus();
    await ServerBrowserPage.type(page, { text: "2:30 PM" });
    expect(await page.locator("#time").inputValue()).toBe("14:30");
  });

  it("types into a field that builds its value from keydown, with and without clear", async () => {
    await page.setContent(
      `<input id=a><input id=b><script>for(const f of[a,b]){f.keys="";f.onkeydown=e=>{if(e.key.length===1){e.preventDefault();f.keys+=e.key}}}</script>`,
    );
    const keys = (selector: string) =>
      page.locator(selector).evaluate((field) => (field as unknown as { keys: string }).keys);
    await ServerBrowserPage.type(page, { locator: "#a", text: "girona42" });
    expect(await keys("#a")).toBe("girona42");
    await ServerBrowserPage.type(page, { locator: "#b", text: "girona42", clear: true });
    expect(await keys("#b")).toBe("girona42");
    await ServerBrowserPage.type(page, { locator: "#b", text: "a".repeat(501), clear: true });
    expect(await keys("#b")).toBe(`girona42${"a".repeat(501)}`);

    await page.setContent(
      `<form onsubmit="event.preventDefault();sent.value='sent'"><label for=e>Email</label><input id=e value=old><input id=d type=date value=2020-02-02><label>Tint <input id=c type=color></label><input id=r type=range><textarea id=t></textarea><input id=sent></form>`,
    );
    await ServerBrowserPage.type(page, { locator: "text=Email", text: "a@b.c", clear: true });
    expect(await page.locator("#e").inputValue()).toBe("a@b.c");
    await ServerBrowserPage.type(page, { locator: "#d", text: "2026-01-31", clear: true });
    expect(await page.locator("#d").inputValue()).toBe("2026-01-31");
    await ServerBrowserPage.type(page, { locator: "text=Tint", text: "#ff0000", clear: true });
    expect(await page.locator("#c").inputValue()).toBe("#ff0000");
    await ServerBrowserPage.type(page, { locator: "#r", text: "70", clear: true });
    expect(await page.locator("#r").inputValue()).toBe("70");
    await ServerBrowserPage.type(page, { locator: "#e", text: "x\ny" });
    await ServerBrowserPage.type(page, { locator: "#t", text: "one\r\ntwo" });
    expect(await page.locator("#t").inputValue()).toBe("one\ntwo");
    expect(await page.locator("#sent").inputValue()).toBe("");
  });

  it("clears just the targeted paragraph while the editor holds focus", async () => {
    await page.setContent("<div contenteditable><p id=p>old</p><p>keep</p><input value=old></div>");
    await ServerBrowserPage.type(page, { locator: "#p", clear: true, text: "new" });
    expect(await page.locator("p").allTextContents()).toEqual(["new", "keep"]);
    await ServerBrowserPage.type(page, { locator: "input", clear: true, text: "inside" });
    expect(await page.locator("input").inputValue()).toBe("inside");
  });

  it.each([
    { caret: "in another paragraph", focusFirst: true },
    { caret: "outside the editor", focusFirst: false },
  ])("types into the targeted paragraph when the caret starts $caret", async ({ focusFirst }) => {
    await page.setContent("<div contenteditable><p id=a>first</p><p id=b>second</p></div>");
    if (focusFirst) await page.locator("#a").click();
    await ServerBrowserPage.type(page, { locator: "#b", text: "X" });
    expect(await page.locator("p").allTextContents()).toEqual(["first", "secondX"]);
  });

  it("stops typing when clearing the target or typing a character moves focus", async () => {
    await page.setContent(
      `<label for=a>Title</label><input id=a value=old oninput="b.focus()"><input id=b value=keep onkeydown="this.value+=event.key">`,
    );
    await expect(
      ServerBrowserPage.type(page, { locator: "text=Title", clear: true, text: "draft" }),
    ).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
      message: expect.stringContaining("0 of 5"),
    });
    expect(await page.locator("#b").inputValue()).toBe("keep");

    expect(await page.locator("#a").inputValue()).toBe("");
    await page.locator("#a").focus();
    // Only the first key re-checks focus; later keys learn of the blur asynchronously, so a slow
    // runner can count blocked keys as sent. The field values show what really landed.
    await expect(ServerBrowserPage.type(page, { text: "draft" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
      message: expect.stringMatching(/Sent [1-5] of 5/),
    });
    expect(await page.locator("#a").inputValue()).toBe("d");
    expect(await page.locator("#b").inputValue()).toBe("keep");

    // Focus can move during the last keydown, before the browser inserts the character.
    await page.setContent(`<input id=a onkeydown="b.focus()"><input id=b value=keep>`);
    await expect(ServerBrowserPage.type(page, { locator: "#a", text: "x" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
    });
    expect(await page.locator("#b").inputValue()).toBe("keep");
    await ServerBrowserPage.type(page, { text: "!" });
    expect(await page.locator("#b").inputValue()).toContain("!");

    // The last keydown can also remove the field, so its character never arrives.
    await page.setContent(
      `<input id=a onkeydown="this.remove()"><script>keys="";onkeypress=e=>keys+=e.key</script>`,
    );
    await expect(ServerBrowserPage.type(page, { locator: "#a", text: "x" })).rejects.toMatchObject({
      tag: "PreviewAutomationExecutionError",
    });
    expect(await page.evaluate("keys")).toBe("");
    await page.setContent(`<input id=a oninput="if(this.value==='xy')this.remove()">`);
    await ServerBrowserPage.type(page, { locator: "#a", text: "xy" });
  });

  it("shows dotted fields as dots wherever their value appears, keeping text values and refs", async () => {
    await page.setContent(`
      <table><tr><td>password:</td><td><input id="pw" type="password" aria-label="Password"></td></tr></table>
      <input aria-label="Username" value="maria">
      <input type="password" aria-label='saved" [ref=e2]: x' placeholder="hint" value="saved-pass">
      <input type="password" role="combobox" aria-label="Code" value="role-pass">
      <input aria-label="PIN" style="-webkit-text-security: disc" value="styled-pass">
      <div contenteditable style="-webkit-text-security: disc">editable-pass</div>
      <iframe srcdoc="<input type=password aria-label=child value=frame-pass>"></iframe>
      <iframe id="blank" src="javascript:false"></iframe>
      <p>Order styled-pass-2</p>
      <script>
        // A frame that never commits a document, filled by its parent.
        blank.contentDocument.body.innerHTML = "<input type=password aria-label=blank value=blank-pass>";
        // Page script can't change the value the snapshot sees.
        Object.defineProperty(HTMLInputElement.prototype, "value", { get: () => "" });
      </script>`);
    await page.frameLocator("iframe[srcdoc]").getByRole("textbox").waitFor();
    await ServerBrowserPage.type(page, { locator: "#pw", text: "typed-pass" });
    const result = await takeSnapshot();
    const tree = String(result.accessibilityTree);
    expect(tree).toContain('textbox "blank"');
    expect(tree).not.toMatch(
      /typed-pass|saved-pass|role-pass|styled-pass|editable-pass|frame-pass|blank-pass/,
    );
    expect(result.visibleText).not.toContain("editable-pass");
    expect(result.visibleText).toContain("Order ••••••••-2");
    expect(tree).toMatch(/textbox "Username" [^\n]*: maria$/m);
    const line = tree.split("\n").find((line) => line.includes('textbox "Password"'));
    expect(line).toMatch(/: •+$/);
    await ServerBrowserPage.type(page, { locator: locators(line)[0]!, text: "next", clear: true });
    expect(await page.locator("#pw").inputValue()).toBe("next");
  });

  it("shows a data: link or blocked data: navigation by media type only", async () => {
    // Chromium keeps raw spaces and quotes in both, so a payload can't be cut at either.
    await page.setContent(`
      <a download href="data:text/plain;charset=&quot;a,b&quot;,head PAYLOAD'tail">Key</a>
      <a href="https://example.com/data:report,2026">Report</a>
      <a href="#">data:text/plain,label</a>
      <a href='"data:text/plain,relative'>Relative</a>
      <a href=" data:text/plain,PAYLOAD">Spaced</a>
      <a href="da&#9;ta:text/plain,PAYLOAD">Tabbed</a>
      <a href="data:text/plain,head&#x2028;PAYLOAD">Separated</a>
      <a href="data:PAYLOAD,x">Typeless</a>
      <a href="&#11;data:text/plain,PAYLOAD">Vertical tab</a>
      <a href="&#8;data:text/plain,PAYLOAD">Backspace</a>
      <a id="controlled">Controlled</a>
      <a id="escaped">Escaped</a>
      <script>
        controlled.href = "\\x01data:text/plain,PAYLOAD";
        escaped.href = "\\x02da\\tta:text/plain,PAYLOAD";
      </script>`);
    const tree = String((await takeSnapshot()).accessibilityTree);
    expect(tree.match(/\/url: data:text\/plain,…$/gm)).toHaveLength(8);
    expect(tree).toContain("/url: data:,…");
    expect(tree).toContain("/url: https://example.com/data:report,2026");
    expect(tree).toMatch(/link "data:text\/plain,label" \[ref=t3-/);
    expect(tree).not.toMatch(/PAYLOAD|tail|charset|\u2028/);
    expect(tree).toContain('/url: "\\"data:text/plain,relative"');
  });

  it("revokes refs after navigation even when labels are identical", async () => {
    await page.goto("data:text/html,<button>continue</button>");
    const locator = buttonLocator((await takeSnapshot()).accessibilityTree, "continue");
    await page.goto("data:text/html,<button>continue</button><p>new document</p>");
    await expect(ServerBrowserPage.click(page, { locator })).rejects.toThrow(/stale/);
  });

  it("does not allow native refs to bypass generation validation", async () => {
    await page.setContent("<button>continue</button>");
    await takeSnapshot();
    await expect(ServerBrowserPage.click(page, { locator: "aria-ref=e1" })).rejects.toThrow(
      /stale/,
    );
  });

  it.each([
    ['<option value="eu">Paris</option><option value="eu"> Berlin </option>', "Berlin"],
    [
      '<option value="a" label="Room 1">A</option><option value="b" label="Room  1">B</option>',
      "Room  1",
    ],
  ])("selects the named option, not an earlier look-alike (%s)", async (options, name) => {
    await page.setContent(`<select>${options}</select>`);
    await ServerBrowserPage.select(page, { selector: "select", values: [name] });
    expect(await page.evaluate("document.querySelector('select').selectedIndex")).toBe(1);
  });

  it("keeps a resolved option exact while waiting for another that loads later", async () => {
    // The option list adds "late" only once it has been read, so the lookup always misses it.
    await page.setContent(`
      <select multiple><option value="a" label="Room 1">A</option><option value="b" label="Room  1">B</option></select>
      <script>
        const select = document.querySelector("select");
        const options = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "options").get;
        Object.defineProperty(select, "options", {
          get() {
            setTimeout(() => options.call(select).length === 2 && select.append(new Option("Later", "late")));
            return options.call(this);
          },
        });
      </script>`);
    await expect(
      ServerBrowserPage.select(page, { selector: "select", values: ["Room  1", "late"] }),
    ).resolves.toEqual({ selected: ["b", "late"] });
  });

  it("waits for text shown inside an iframe", async () => {
    await page.setContent('<iframe srcdoc="<p>Hello</p>"></iframe>');
    await page.frameLocator("iframe").getByText("Hello").waitFor();
    await ServerBrowserPage.waitFor(page, { text: "Hello", timeoutMs: 1_000 });
  });

  it("evaluates top-level await and returns the last expression's value", async () => {
    await page.setContent("<title>Ready</title>");
    const result = await ServerBrowserPage.evaluate(
      page,
      cdp,
      { expression: "await Promise.resolve(); document.title" },
      5_000,
    );
    expect(result).toBe("Ready");
  });

  it("still awaits the promise an async function returns", async () => {
    const result = await ServerBrowserPage.evaluate(
      page,
      cdp,
      { expression: "(async () => { await 0; return 1 })()" },
      5_000,
    );
    expect(result).toBe(1);
  });

  it("does not rerun an expression whose awaited browser call rejects with a SyntaxError", async () => {
    let posts = 0;
    await page.route("http://preview.test/**", (route) => {
      if (route.request().method() === "POST") posts++;
      return route.fulfill({ contentType: "text/html", body: "<title>Ready</title>" });
    });
    await page.goto("http://preview.test/");
    const evaluation = ServerBrowserPage.evaluate(
      page,
      cdp,
      {
        expression:
          "(async () => { const r = await fetch('/api', { method: 'POST' }); return r.json() })()",
      },
      5_000,
    );
    await expect(evaluation).rejects.toThrow("is not valid JSON");
    expect(posts).toBe(1);
  });
});

describe("server browser snapshot screenshot", () => {
  let browser: Browser;
  let context: BrowserContext;

  beforeAll(async () => {
    // ServerBrowserContexts launches with these, and the capture scale depends on them.
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-gpu", "--force-device-scale-factor=2"],
    });
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
  });
  afterEach(async () => {
    await context.close();
  });

  // Blue on the left half and red on the right, so a mirrored left half shows up on the right.
  const halves = (overlay: string) => `
    <style>
      body { margin: 0; background: white; }
      .half { position: absolute; top: 0; width: 640px; height: 800px; }
      .overlay { position: fixed; inset: 0; ${overlay} }
    </style>
    <div class="half" style="left: 0; background: #2563eb"></div>
    <div class="half" style="left: 640px; background: #ef4444"></div>
    <div class="overlay"></div>`;

  const screenshotOf = async (html: string) => {
    const page = await context.newPage();
    await page.setContent(html);
    const input = {
      page,
      cdp: await context.newCDPSession(page),
      includeImage: true,
      renderScale: 2,
      fullScreenshot: true,
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
    };
    const { screenshot, fullScreenshot } = await ServerBrowserPage.snapshot(input);
    if (!screenshot) throw new Error("The snapshot took no screenshot.");
    // The server has no DOM types, so the decoder runs as page source.
    const points = [
      [0.15, 0.75],
      [0.85, 0.25],
      [0.85, 0.75],
    ];
    const pixels = (await page.evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(screenshot.data)}), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      return ${JSON.stringify(points)}.map(([x, y]) =>
        Array.from(context.getImageData(x * bitmap.width, y * bitmap.height, 1, 1).data),
      );
    })()`)) as Array<[number, number, number, number]>;
    return { screenshot, fullScreenshot, pixels };
  };
  const colorOf = ([red, green, blue]: readonly [number, number, number, number]) =>
    blue - red > 100 ? "blue" : red - blue > 100 ? "red" : `rgb(${red}, ${green}, ${blue})`;

  it("captures a blurred backdrop-filter page as rendered, not mirrored", async () => {
    const { screenshot, pixels } = await screenshotOf(halves("backdrop-filter: blur(4px);"));

    expect({
      size: [screenshot.width, screenshot.height],
      colors: pixels.map(colorOf),
    }).toEqual({ size: [1280, 800], colors: ["blue", "red", "red"] });
  });

  it("captures a plain page at the shrunk size with its content in place", async () => {
    const { screenshot, fullScreenshot, pixels } = await screenshotOf(halves(""));

    expect({
      size: [screenshot.width, screenshot.height],
      fullSize: [fullScreenshot?.width, fullScreenshot?.height],
      colors: pixels.map(colorOf),
    }).toEqual({
      size: [1280, 800],
      fullSize: [2560, 1600],
      colors: ["blue", "red", "red"],
    });
  });
});

describe("server browser drag", () => {
  it("fails the drag, not the server, when it times out while the cursor is still moving", async () => {
    const timedOut = new Error("locator.dragTo: Timeout 30000ms exceeded.");
    const box = { x: 0, y: 0, width: 20, height: 20 };
    const targetBox = Promise.withResolvers<typeof box>();
    const page = {
      locator: (selector: string) =>
        selector === "#card"
          ? {
              scrollIntoViewIfNeeded: async () => {},
              boundingBox: async () => box,
              dragTo: () => Promise.reject(timedOut),
            }
          : { boundingBox: () => targetBox.promise },
    } as unknown as Page;
    const unobserved: Array<unknown> = [];
    const onUnhandled = (reason: unknown) => unobserved.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let finished = false;
      const settled = ServerBrowserPage.drag(page, { source: "#card", target: "#lane" }).then(
        () => null,
        (error: unknown) => error,
      );
      void settled.then(() => (finished = true));
      // Two macrotask turns: Node reports a rejection nobody observed after the first.
      for (let turn = 0; turn < 2; turn++) {
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Node emits unhandledRejection only between macrotasks; no promise can mark that point.
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(finished).toBe(false);
      targetBox.resolve(box);

      expect(await settled).toBe(timedOut);
      expect(unobserved).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("server browser human-like input", () => {
  it("moves along a path before clicking only when asked, and types key by key either way", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <button id="go" style="margin:200px" onclick="window.clicks++">go</button>
        <input id="plain"><input id="human">
        <script>
          window.clicks = 0;
          window.events = [];
          for (const type of ["mousemove", "mousedown", "mouseup", "keydown"])
            addEventListener(type, (event) => events.push(event.type), true);
        </script>`);
      const takeEvents = async () => (await page.evaluate("events.splice(0)")) as Array<string>;

      await ServerBrowserPage.type(page, { locator: "#plain", text: "Ada" });
      expect(await takeEvents()).toEqual(["keydown", "keydown", "keydown"]);

      await ServerBrowserPage.click(page, { locator: "#go", humanLike: true });
      const clickEvents = await takeEvents();
      const pressed = clickEvents.indexOf("mousedown");
      expect(clickEvents.slice(0, pressed).filter((type) => type === "mousemove").length).toBe(
        pressed,
      );
      expect(pressed).toBeGreaterThanOrEqual(8);
      expect(clickEvents.slice(pressed)).toEqual(["mousedown", "mouseup"]);
      expect(await page.evaluate("clicks")).toBe(1);

      await ServerBrowserPage.type(page, { locator: "#human", text: "Ada", humanLike: true });
      expect(await takeEvents()).toEqual(["keydown", "keydown", "keydown"]);
      expect(await page.inputValue("#plain")).toBe("Ada");
      expect(await page.inputValue("#human")).toBe("Ada");
    } finally {
      await browser.close();
    }
  });
});

describe("server browser click", () => {
  it("clicks a target the page replaced while it was being scrolled into view", async () => {
    let scrolls = 0;
    const clicks: Array<unknown> = [];
    const page = {
      locator: () => ({
        // Playwright resolves the node once; a page re-rendering it detaches that node.
        scrollIntoViewIfNeeded: async () => {
          if (scrolls++ === 0) {
            throw new Error("locator.scrollIntoViewIfNeeded: Element is not attached to the DOM");
          }
        },
        boundingBox: async () => ({ x: 0, y: 0, width: 20, height: 20 }),
        click: async (options: unknown) => {
          clicks.push(options);
        },
        count: async () => 1,
      }),
      once: () => {},
      off: () => {},
    } as unknown as Page;

    await expect(ServerBrowserPage.click(page, { selector: "#save" })).resolves.toEqual({
      x: 10,
      y: 10,
    });
    expect(clicks).toHaveLength(1);
  });
});

describe("recording encoder cursor", () => {
  it("glides the agent cursor to its target and rings the click on arrival", async () => {
    let now = 0;
    const drawn: Array<{
      readonly at: number;
      readonly kind: "cursor" | "ring";
      readonly x: number;
    }> = [];
    const context = {
      drawImage: () => {},
      fillRect: () => {},
      save: () => {},
      restore: () => {},
      scale: () => {},
      fill: () => {},
      stroke: () => {},
      beginPath: () => {},
      translate: (x: number) => drawn.push({ at: now, kind: "cursor", x: x + 2 }),
      arc: (x: number) => drawn.push({ at: now, kind: "ring", x }),
    };
    class FakeRecorder {
      static isTypeSupported = () => true;
      stream = { getTracks: () => [] };
      onstart = () => {};
      start() {
        this.onstart();
      }
    }
    const sandbox = NodeVM.createContext({
      Uint8Array,
      Blob,
      Promise,
      Math,
      Path2D: function Path2D() {},
      MediaRecorder: FakeRecorder,
      performance: { now: () => now },
      setInterval: () => 0,
      clearInterval: () => {},
      createImageBitmap: async () => ({ width: 100, height: 100, close: () => {} }),
      document: {
        createElement: () => ({ getContext: () => context, captureStream: () => ({}) }),
      },
      window: {} as {
        __t3Recorder?: {
          frame(data: string, width: number): Promise<boolean>;
          cursor(x: number, y: number, click: boolean): void;
        };
      },
    });
    NodeVM.runInContext(ServerBrowserPage.recordingEncoderScript(30), sandbox);
    const recorder = sandbox.window.__t3Recorder!;
    await recorder.frame("", 100);
    recorder.cursor(0, 0, false);
    now = 1000;
    recorder.cursor(80, 0, false);
    const glide = ServerBrowserPage.RECORDING_CURSOR_GLIDE_MS;
    const at = (time: number, kind: "cursor" | "ring") =>
      drawn.findLast((entry) => entry.at === time && entry.kind === kind)?.x;

    now = 1000 + glide / 2;
    recorder.cursor(80, 0, true);
    expect(at(now, "cursor")).toBeCloseTo(70);
    expect(at(now, "ring")).toBeUndefined();

    now = 1000 + glide + 100;
    recorder.cursor(80, 0, false);
    expect(at(now, "cursor")).toBe(80);
    expect(at(now, "ring")).toBe(80);
  });
});

describe("observation quiet readiness", () => {
  const createQuietHarness = (initialHref = "http://app.test/start") => {
    let now = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { readonly at: number; readonly fn: () => void }>();
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    let observerCount = 0;
    let activeObservers = 0;
    let pendingRecords: Array<object> = [];
    const observers = new Set<{ readonly callback: () => void; active: boolean }>();

    const addTo = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
      let set = map.get(type);
      if (!set) {
        set = new Set();
        map.set(type, set);
      }
      set.add(fn);
    };
    const removeFrom = (map: Map<string, Set<() => void>>, type: string, fn: () => void) => {
      map.get(type)?.delete(fn);
    };
    const countListeners = (map: Map<string, Set<() => void>>) =>
      [...map.values()].reduce((total, set) => total + set.size, 0);

    class FakeMutationObserver {
      private readonly entry: { readonly callback: () => void; active: boolean };
      constructor(callback: () => void) {
        observerCount += 1;
        this.entry = { callback, active: false };
      }
      observe() {
        if (!this.entry.active) {
          this.entry.active = true;
          activeObservers += 1;
          observers.add(this.entry);
        }
      }
      disconnect() {
        if (this.entry.active) {
          this.entry.active = false;
          activeObservers -= 1;
          observers.delete(this.entry);
        }
      }
      takeRecords() {
        const records = pendingRecords;
        pendingRecords = [];
        return records;
      }
    }

    const doc = {
      readyState: "complete" as "loading" | "interactive" | "complete",
      documentElement: {} as object,
      addEventListener: (type: string, fn: () => void) => addTo(docListeners, type, fn),
      removeEventListener: (type: string, fn: () => void) => removeFrom(docListeners, type, fn),
    };
    const loc = { href: initialHref };
    const win = {
      addEventListener: (type: string, fn: () => void) => addTo(winListeners, type, fn),
      removeEventListener: (type: string, fn: () => void) => removeFrom(winListeners, type, fn),
    };

    const scheduleTimer = (fn: () => void, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { at: now + Math.max(0, delay), fn });
      return id;
    };
    const cancelTimer = (id?: number) => {
      if (id !== undefined) timers.delete(id);
    };

    const sandbox = NodeVM.createContext({
      Promise,
      Set,
      Math,
      MutationObserver: FakeMutationObserver,
      performance: { now: () => now },
      setTimeout: scheduleTimer,
      clearTimeout: cancelTimer,
      document: doc,
      location: loc,
      window: win,
    });

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    const advance = async (ms: number, fireTimers = true) => {
      const target = now + ms;
      if (!fireTimers) {
        now = target;
        await flush();
        return;
      }
      for (;;) {
        let nextId: number | undefined;
        let nextAt = Infinity;
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < nextAt) {
            nextAt = timer.at;
            nextId = id;
          }
        }
        if (nextId === undefined) break;
        const timer = timers.get(nextId)!;
        timers.delete(nextId);
        now = timer.at;
        timer.fn();
        await flush();
      }
      now = target;
      await flush();
    };

    const startWait = (options?: Parameters<typeof ServerBrowserPage.quietReadinessScript>[0]) => {
      let settled: string | undefined;
      const promise = (
        NodeVM.runInContext(
          ServerBrowserPage.quietReadinessScript(options),
          sandbox,
        ) as Promise<string>
      ).then((value) => {
        settled = value;
        return value;
      });
      return { promise, value: () => settled };
    };

    return {
      doc,
      loc,
      advance,
      startWait,
      mutate: () => {
        for (const entry of [...observers]) entry.callback();
      },
      emitDoc: (type: string) => {
        for (const fn of [...(docListeners.get(type) ?? [])]) fn();
      },
      emitWin: (type: string) => {
        for (const fn of [...(winListeners.get(type) ?? [])]) fn();
      },
      queuePendingMutation: () => {
        pendingRecords.push({});
      },
      observerCount: () => observerCount,
      activeObservers: () => activeObservers,
      listenerCount: () => countListeners(docListeners) + countListeners(winListeners),
      timerCount: () => timers.size,
    };
  };

  it("reuses elapsed quiet on closely spaced reads, resets on mutations/inputs/caps, and cleans up on expiry or burst", async () => {
    const harness = createQuietHarness();

    const first = harness.startWait();
    await harness.advance(99);
    expect(first.value()).toBeUndefined();
    await harness.advance(1);
    expect(first.value()).toBe("dom_quiet");
    expect(harness.observerCount()).toBe(1);
    expect(harness.activeObservers()).toBe(1);

    await harness.advance(134);
    const reused = harness.startWait();
    await harness.advance(0);
    expect(reused.value()).toBe("dom_quiet");
    expect(harness.observerCount()).toBe(1);

    harness.mutate();
    await harness.advance(40);
    const afterMutation = harness.startWait();
    await harness.advance(59);
    expect(afterMutation.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterMutation.value()).toBe("dom_quiet");

    harness.queuePendingMutation();
    const afterPending = harness.startWait();
    await harness.advance(99);
    expect(afterPending.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterPending.value()).toBe("dom_quiet");

    // A click with an 80ms delayed DOM update resets pre-action quiet so the update is caught.
    harness.emitWin("click");
    await harness.advance(10);
    const afterDelayedClick = harness.startWait({ maxCreditMs: 7 });
    await harness.advance(70);
    expect(afterDelayedClick.value()).toBeUndefined();
    harness.mutate();
    await harness.advance(99);
    expect(afterDelayedClick.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterDelayedClick.value()).toBe("dom_quiet");

    // Node action floor caps credited quiet even without a main-frame event (e.g. iframe click).
    await harness.advance(200);
    const afterIframeAction = harness.startWait({ maxCreditMs: 10 });
    await harness.advance(89);
    expect(afterIframeAction.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterIframeAction.value()).toBe("dom_quiet");

    // Idle expiry disconnects the observer and removes every listener if no second read arrives.
    await harness.advance(ServerBrowserPage.QUIET_OBSERVER_TTL_MS);
    expect(harness.activeObservers()).toBe(0);
    expect(harness.listenerCount()).toBe(0);
    expect(harness.timerCount()).toBe(0);

    const afterExpiry = harness.startWait();
    await harness.advance(99);
    expect(afterExpiry.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterExpiry.value()).toBe("dom_quiet");
    expect(harness.observerCount()).toBe(2);

    // Even if a background tab throttles the idle timer, passing expiresAt forces a fresh wait.
    await harness.advance(ServerBrowserPage.QUIET_OBSERVER_TTL_MS, false);
    const afterThrottledExpiry = harness.startWait();
    await harness.advance(99);
    expect(afterThrottledExpiry.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterThrottledExpiry.value()).toBe("dom_quiet");
    expect(harness.observerCount()).toBe(3);

    // Rapid idle mutations disconnect before TTL so noisy idle pages do zero ongoing work.
    for (let i = 0; i < 32; i++) harness.mutate();
    expect(harness.activeObservers()).toBe(0);
    expect(harness.listenerCount()).toBe(0);
  });

  it("resets on loading state, URL/root replacement, pagehide, and disconnects on budget exhaustion", async () => {
    const harness = createQuietHarness();

    const initial = harness.startWait();
    await harness.advance(ServerBrowserPage.QUIET_MS);
    expect(initial.value()).toBe("dom_quiet");

    harness.loc.href = "http://app.test/step-2";
    const afterUrl = harness.startWait();
    await harness.advance(99);
    expect(afterUrl.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterUrl.value()).toBe("dom_quiet");

    harness.doc.documentElement = {};
    const afterRootSwap = harness.startWait();
    await harness.advance(99);
    expect(afterRootSwap.value()).toBeUndefined();
    await harness.advance(1);
    expect(afterRootSwap.value()).toBe("dom_quiet");
    expect(harness.observerCount()).toBe(2);

    harness.doc.readyState = "loading";
    const whileLoading = harness.startWait();
    await harness.advance(200);
    expect(whileLoading.value()).toBeUndefined();
    harness.doc.readyState = "interactive";
    harness.emitDoc("DOMContentLoaded");
    await harness.advance(99);
    expect(whileLoading.value()).toBeUndefined();
    await harness.advance(1);
    expect(whileLoading.value()).toBe("dom_quiet");

    harness.mutate();
    const busy = harness.startWait();
    for (let elapsed = 0; elapsed < ServerBrowserPage.QUIET_BUDGET_MS; elapsed += 20) {
      await harness.advance(20);
      if (elapsed + 20 < ServerBrowserPage.QUIET_BUDGET_MS) harness.mutate();
    }
    expect(busy.value()).toBe("budget_exhausted");
    expect(harness.activeObservers()).toBe(0);
    expect(harness.listenerCount()).toBe(0);

    const hidden = harness.startWait();
    harness.emitWin("pagehide");
    await harness.advance(0);
    expect(hidden.value()).toBe("page_changed");
    expect(harness.activeObservers()).toBe(0);
    expect(harness.listenerCount()).toBe(0);
  });
});
