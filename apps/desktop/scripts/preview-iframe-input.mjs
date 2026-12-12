// Run with node apps/desktop/scripts/preview-iframe-input.mjs [electron-binary].
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { WebSocketServer } from "@effect/platform-node/NodeWS";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { chromium } from "playwright-core";

import { make } from "../src/preview/DesktopBrowserHost.ts";
import { click, observe, press, type } from "../../server/src/preview/ServerBrowserPage.ts";

const require = NodeModule.createRequire(import.meta.url);

const form = `<form>
  <label>Cardholder <input id="cardholder" autocomplete="cc-name" value="previous name"></label>
  <label>Card number <input id="number" autocomplete="cc-number"></label>
</form>`;
const iframe = (src) => `<iframe src="${src}" style="width:480px;height:200px;border:0"></iframe>`;

async function runInElectron(userData) {
  const { app, BrowserWindow } = require("electron");
  app.setPath("userData", userData);
  app.setPath("sessionData", userData);
  app.commandLine.appendSwitch("site-per-process");
  app.commandLine.appendSwitch(
    "host-resolver-rules",
    "MAP outer.test 127.0.0.1, MAP inner.test 127.0.0.1",
  );

  const fixture = NodeHttp.createServer((req, res) => {
    const { port } = fixture.address();
    const inner = `http://inner.test:${port}/form`;
    res.setHeader("Content-Type", "text/html");
    switch (req.url) {
      case "/single":
        return res.end(iframe(`http://127.0.0.1:${port}/form`));
      case "/nested":
      case "/open-shadow":
      case "/closed-shadow":
        return res.end(iframe(`http://outer.test:${port}/outer${req.url}`));
      case "/outer/nested":
        return res.end(iframe(inner));
      case "/outer/open-shadow":
      case "/outer/closed-shadow":
        return res.end(`<div id="shadow"></div><script>
          document.querySelector("#shadow").attachShadow({mode: "${req.url === "/outer/open-shadow" ? "open" : "closed"}"}).innerHTML =
            ${JSON.stringify(iframe(inner))};
        </script>`);
      case "/form":
        return res.end(form);
      default:
        return res.end('<input id="composer" value="draft">');
    }
  });

  fixture.listen(0, "127.0.0.1");
  await NodeEvents.once(fixture, "listening");
  const origin = `http://localhost:${fixture.address().port}`;
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await NodeEvents.once(relay, "listening");
  const host = await Effect.runPromise(make);
  const tabs = new Map();
  const events = Effect.runFork(
    host.events.pipe(
      Stream.runForEach((line) =>
        Effect.sync(() => {
          const event = JSON.parse(Buffer.from(line).toString());
          const tab = tabs.get(event.tabId);
          if (event.type === "attached") tab?.resolve();
          if (event.type === "cdp") tab?.socket?.send(event.message);
        }),
      ),
    ),
  );
  relay.on("connection", (socket, request) => {
    const tabId = request.url.slice(1);
    const tab = tabs.get(tabId);
    if (!tab) return socket.close();
    tab.socket = socket;
    socket.on("message", (message) => {
      Effect.runSync(
        host.handleCommandLine(
          JSON.stringify({
            type: "cdp",
            threadId: "fixture",
            tabId,
            message: message.toString(),
          }),
        ),
      );
    });
  });

  await app.whenReady();
  const window = new BrowserWindow({ show: false, webPreferences: { webviewTag: true } });
  await window.loadURL(origin);
  let failed = false;
  for (const tabId of ["single", "nested", "open-shadow", "closed-shadow"]) {
    const key = { threadId: "fixture", tabId };
    const tab = Promise.withResolvers();
    tabs.set(tabId, tab);
    try {
      const attached = NodeEvents.once(window.webContents, "did-attach-webview");
      await window.webContents.executeJavaScript(`(() => {
        document.querySelector("#composer").focus();
        const view = document.createElement("webview");
        view.id = ${JSON.stringify(tabId)};
        view.style = "position:absolute;left:-100000px;top:-100000px;width:800px;height:600px";
        view.src = ${JSON.stringify(`${origin}/${tabId}`)};
        document.body.append(view);
      })()`);
      const [, guest] = await attached;
      const debuggee = guest.debugger;
      debuggee.attach("1.3");
      host.setShown(key, false);
      host.attach(key, { webContents: guest, debugger: debuggee });
      await tab.promise;
      const browser = await chromium.connectOverCDP(
        `ws://127.0.0.1:${relay.address().port}/${tabId}`,
        { isLocal: true, timeout: 5_000 },
      );
      const [page] = browser.contexts()[0].pages();
      const isForm = (frame) => frame.url().endsWith("/form");
      const frame =
        page.frames().find(isForm) ??
        (await page.waitForEvent("framenavigated", {
          predicate: isForm,
          timeout: 5_000,
        }));
      const field = frame.locator("#cardholder");
      const text = "Test Cardholder";
      NodeAssert.ok(!guest.focusedFrame, "the preview must start without native focus");
      if (tabId === "closed-shadow") {
        // Playwright knows the frame even when the page accessibility snapshot can't name its owner.
        await field.fill(text, { timeout: 5_000 });
      } else {
        const box = await field.boundingBox({ timeout: 5_000 });
        NodeAssert.ok(box, "the field should have a bounding box");
        await click(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
        NodeAssert.ok(!guest.focusedFrame, "the click must leave the preview without native focus");
        const observation = await observe({
          page,
          cdp: await page.context().newCDPSession(page),
          renderScale: "display",
          includeImage: false,
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
        });
        const ref = observation.tree?.match(/textbox "Cardholder" \[ref=([^\]]+)\]/)?.[1];
        NodeAssert.ok(ref, "the field should have an accessibility ref");
        await type(page, {
          locator: `aria-ref=${observation.refPrefix}${ref}`,
          text,
          clear: true,
          timeoutMs: 5_000,
        });
      }
      NodeAssert.equal(await field.inputValue({ timeout: 5_000 }), text);
      NodeAssert.equal(await frame.locator("#number").inputValue({ timeout: 5_000 }), "");
      await field.evaluate((input) => {
        input.addEventListener(
          "keydown",
          (event) => {
            if (event.key === "Escape") input.dataset.escaped = "true";
          },
          { once: true },
        );
      });
      await press(page, { key: "Escape" });
      NodeAssert.equal(await field.getAttribute("data-escaped"), "true");
      NodeAssert.equal(
        await window.webContents.executeJavaScript('document.querySelector("#composer").value'),
        "draft",
      );
      console.log(`PASS ${tabId}`);
    } catch (error) {
      failed = true;
      console.error(`FAIL ${tabId}`, error);
    } finally {
      host.detach(key);
      tab.socket?.terminate();
      tabs.delete(tabId);
      await window.webContents.executeJavaScript(
        `document.getElementById(${JSON.stringify(tabId)})?.remove()`,
      );
    }
  }
  window.destroy();
  events.interruptUnsafe();
  relay.close();
  fixture.closeAllConnections();
  fixture.close();
  return failed ? 1 : 0;
}

if (process.versions.electron) {
  const { app } = require("electron");
  void runInElectron(process.argv[2]).then(
    (status) => app.exit(status),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
} else {
  const electron = process.argv[2] ?? require("electron");
  const userData = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-preview-iframe-"));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = NodeChildProcess.spawnSync(
      electron,
      [NodeURL.fileURLToPath(import.meta.url), userData],
      {
        env,
        stdio: "inherit",
        timeout: 45_000,
      },
    );
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    NodeFS.rmSync(userData, { recursive: true, force: true });
  }
}
