import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";

import { assert, describe, it } from "vite-plus/test";

import { devAppPattern } from "./dev-app-cleanup.ts";
import { makeDevelopmentBootstrap, isDevAppMainProcess } from "./electron-launcher.mjs";

describe("electron development launcher", () => {
  it("recognizes only the main process of this bundle's app", () => {
    const executable =
      "/work/t3code/apps/desktop/.electron-runtime/T3 Code (Dev).app/Contents/MacOS/Electron";
    const paths = [executable];
    assert.equal(isDevAppMainProcess(executable, paths), true);
    assert.equal(isDevAppMainProcess(`${executable} --t3code-dev-runner-child`, paths), true);
    // The backend child runs the same executable on the server entry.
    assert.equal(
      isDevAppMainProcess(
        `${executable} /work/t3code/apps/server/dist/bin.mjs --bootstrap-fd 3`,
        paths,
      ),
      false,
    );
    assert.equal(
      isDevAppMainProcess(
        "/work/t3code/apps/desktop/.electron-runtime/T3 Code (Dev).app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process",
        paths,
      ),
      false,
    );
    assert.equal(
      isDevAppMainProcess(
        "/other/t3code/apps/desktop/.electron-runtime/T3 Code (Dev).app/Contents/MacOS/Electron",
        paths,
      ),
      false,
    );
  });

  it("boots without shell arguments and preserves the live runner environment", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bootstrap-"));
    try {
      const environmentFilePath = NodePath.join(directory, "env.json");
      const mainEntryPath = NodePath.join(directory, "main.cjs");
      const bootstrapPath = NodePath.join(directory, "index.cjs");
      NodeFS.writeFileSync(
        environmentFilePath,
        JSON.stringify({ T3_TEST_LIVE: "fallback", T3_TEST_FALLBACK: "from file" }),
      );
      NodeFS.writeFileSync(
        mainEntryPath,
        "process.stdout.write(JSON.stringify({ live: process.env.T3_TEST_LIVE, fallback: process.env.T3_TEST_FALLBACK, args: process.argv.slice(2) }));",
      );
      NodeFS.writeFileSync(
        bootstrapPath,
        makeDevelopmentBootstrap({ mainEntryPath, desktopRoot: directory, environmentFilePath }),
      );
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [bootstrapPath, "t3code-dev://test"],
        { env: { ...process.env, T3_TEST_LIVE: "runner", T3_TEST_FALLBACK: "" }, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        live: "runner",
        fallback: "from file",
        args: ["t3code-dev://test", `--t3code-dev-root=${directory}`],
      });
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
import { makeDevelopmentEnvironmentScript } from "./electron-launcher.mjs";

it
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Native pgrep is unavailable on Windows.
  .skipIf(NodeOS.platform() === "win32")
  .each([
    "/tmp/t3-feature.one/apps/desktop",
    "/tmp/t3-feature.one [two](three)+?^${four}|back\\slash*/apps/desktop",
  ])("dev cleanup matches only the literal root argument: %s", async (desktopDir) => {
  const pattern = devAppPattern(desktopDir);
  const flag = `--t3code-dev-root=${desktopDir}`;
  const argvCases = [
    [flag],
    [flag, "main.cjs"],
    [flag.replace(".one", "Xone")],
    [`${flag}-two`],
    [`prefix${flag}`],
    [`--t3code-dev-root=/other${desktopDir}`],
  ];
  const children = [];
  try {
    for (const args of argvCases) {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "process.send('ready'); setInterval(() => {}, 1000)", "--", ...args],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      children.push(child);
      await Promise.race([
        NodeEvents.once(child, "message"),
        NodeEvents.once(child, "exit").then(() => {
          throw new Error("Fixture exited before readiness");
        }),
      ]);
    }
    // Use the native ERE engine, but never execute the launcher's signal-producing command.
    const result = NodeChildProcess.spawnSync(
      "pgrep",
      ["-P", String(process.pid), "-f", "--", pattern],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const matches = result.stdout.trim().split(/\s+/).map(Number);
    assert.sameMembers(
      matches,
      children.slice(0, 2).map((child) => child.pid),
    );
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = NodeEvents.once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }),
    );
  }
});

it("dev environment script carries the desktop user data override into link cold starts", () => {
  const script = makeDevelopmentEnvironmentScript({
    VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
    T3CODE_DESKTOP_USER_DATA_DIR: "/tmp/side-by-side-profile",
  });
  assert.include(
    script,
    `if [ -z "\${T3CODE_DESKTOP_USER_DATA_DIR:-}" ]; then export T3CODE_DESKTOP_USER_DATA_DIR='/tmp/side-by-side-profile'; fi`,
  );
});
