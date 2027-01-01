import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  desktopDir,
  isDevAppMainProcess,
  resolveMacLauncherPaths,
  resolveDevProtocolClient,
  resolveElectronLaunchCommand,
} from "./electron-launcher.mjs";
import * as DevAppCleanup from "./dev-app-cleanup.ts";
import { waitForResources } from "./wait-for-resources.mjs";
import { createLaunchLimiter } from "./launch-limiter.mjs";

const devServerUrl = process.env.VITE_DEV_SERVER_URL?.trim();
if (!devServerUrl) {
  throw new Error("VITE_DEV_SERVER_URL is required for desktop development.");
}

const devServer = new URL(devServerUrl);
const port = Number.parseInt(devServer.port, 10);
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`VITE_DEV_SERVER_URL must include an explicit port: ${devServerUrl}`);
}

const requiredFiles = [
  "dist-electron/main.cjs",
  "dist-electron/electron/WindowsForegroundFocusWorker.cjs",
  "dist-electron/preload.cjs",
  "dist-electron/snapShot/GlobalShiftShortcutWorker.cjs",
  "dist-electron/snapShot/RegionSnapShotWorker.cjs",
  "dist-electron/snapShot/SnapShotAccessibilityWorker.cjs",
  "../server/dist/bin.mjs",
];
const runtimeDir = NodePath.join(desktopDir, ".electron-runtime");
const runnerPidPath = NodePath.join(runtimeDir, "dev-runner.pid");
// The server bundle is not watched here: the desktop main restarts only its
// backend when the bundle changes. A relaunch request comes from a copy of the
// bundle that macOS started without this runner (see src/main.ts).
const watchedDirectories = [
  { directory: "dist-electron", files: new Set(["main.cjs", "preload.cjs"]) },
  {
    directory: "dist-electron/electron",
    files: new Set(["WindowsForegroundFocusWorker.cjs"]),
  },
  {
    directory: "dist-electron/snapShot",
    files: new Set([
      "GlobalShiftShortcutWorker.cjs",
      "RegionSnapShotWorker.cjs",
      "SnapShotAccessibilityWorker.cjs",
    ]),
  },
  { directory: ".electron-runtime", files: new Set(["relaunch-request"]) },
];
const forcedShutdownTimeoutMs = 1_500;
const restartDebounceMs = 120;
// An app that exits on its own this soon after starting (a crash, or a copy that lost the
// single-instance lock to a window still running) is retried with backoff, then left stopped
// until the next rebuild, so the supervisor never respawns it in a loop.
const quickExitWindowMs = 10_000;
const maxQuickExits = 3;
const quickExitBackoffMs = 1_000;
// Tags our launches; the app's second-instance handler does not focus the running window for them.
const devSupervisedLaunchFlag = "--t3code-dev-supervised";
// DesktopLifecycle exits with this code in development to ask us for a relaunch.
const devRelaunchExitCode = 75;
const childTreeGracePeriodMs = 1_200;
const remoteDebuggingPort = process.env.T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT?.trim();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone dev script has no Effect runtime.
const hostPlatform = NodeOS.platform();
const parentPid = process.ppid;
const parentWatchIntervalMs = 1_000;

NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-browser-secret.mjs")],
  { stdio: "inherit" },
);
NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-apple-speech.mjs")],
  { stdio: "inherit" },
);
NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(desktopDir, "scripts/build-mac-modifier-pair.ts")],
  { stdio: "inherit" },
);

await waitForResources({
  baseDir: desktopDir,
  files: requiredFiles,
  tcpHost: devServer.hostname,
  tcpPort: port,
});

const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
const devProtocolClient = resolveDevProtocolClient();
if (devProtocolClient) {
  childEnv.T3CODE_DESKTOP_APP_USER_MODEL_ID = devProtocolClient.appBundleId;
  childEnv.T3CODE_DESKTOP_PROTOCOL_REGISTRATION_MANAGED = "1";
}
const electronExecutablePath = resolveElectronLaunchCommand().electronPath;
// The launcher script is not what runs: LaunchServices starts the bundle's own
// Electron executable, so that is the path to look for.
const appExecutablePaths = [
  electronExecutablePath,
  ...(devProtocolClient
    ? [resolveMacLauncherPaths(devProtocolClient.appBundlePath).runtimeElectronBinaryPath]
    : []),
];
// Marks an instance this runner started; src/main.ts hands any other copy of
// the bundle over to the runner instead of letting it fight for the backend port.
const runnerChildArgument = "--t3code-dev-runner-child";
// macOS attributes Accessibility and Screen Recording to the app that
// *launched* a process, not to the process itself. Spawned directly, the app
// would inherit whatever terminal or tool started this runner and lose the
// T3 Code (Dev) grant. Launched through LaunchServices it is its own app.
const launchedThroughLaunchServices = hostPlatform === "darwin" && devProtocolClient !== null;
const appLogPath = NodePath.join(NodePath.dirname(runnerPidPath), "dev-app.log");
// A runner restarts the app for edits and relaunch requests. Several launches
// in a few seconds means something is looping, so stop rather than keep opening apps.
const launchLimiter = createLaunchLimiter({ max: 4, windowMs: 30_000 });
const mainBundlePath = NodePath.join(desktopDir, "dist-electron", "main.cjs");

NodeFS.mkdirSync(runtimeDir, { recursive: true });
NodeFS.writeFileSync(runnerPidPath, String(process.pid));

// Rebuild the server bundle on every server edit (about a second).
// --no-clean keeps old chunks in place so the running backend can still load
// them until the desktop main restarts it on the new bundle.
const serverDir = NodePath.join(desktopDir, "../server");
const serverWatch = NodeChildProcess.spawn(
  process.execPath,
  [
    NodePath.join(desktopDir, "scripts/exit-with-parent.mjs"),
    NodePath.join(serverDir, "node_modules/.bin/vp"),
    "pack",
    "--watch",
    "--no-clean",
    "--logLevel",
    "warn",
  ],
  {
    cwd: serverDir,
    env: process.env,
    // The watcher stops when this pipe closes, so it cannot outlive a runner
    // that dies without reaching shutdown (SIGKILL, a crash).
    stdio: ["pipe", "inherit", "inherit"],
    // vp runs the real watcher as its own child, so give them a process
    // group that shutdown can signal as a whole.
    detached: hostPlatform !== "win32",
  },
);

function stopServerWatch(signal) {
  try {
    if (hostPlatform !== "win32" && serverWatch.pid !== undefined) {
      process.kill(-serverWatch.pid, signal);
    } else {
      serverWatch.kill(signal);
    }
  } catch {
    // Already exited.
  }
}

let shuttingDown = false;
let restartTimer = null;
let currentApp = null;
let quickExits = 0;
// Bumped by each rebuild, so a crash recovery that started before it stands down.
let rebuildGeneration = 0;
let restartQueue = Promise.resolve();
const expectedExits = new WeakSet();
const watchers = [];

function killChildTreeByPid(pid, signal) {
  if (hostPlatform === "win32" || typeof pid !== "number") {
    return;
  }

  NodeChildProcess.spawnSync("pkill", [`-${signal}`, "-P", String(pid)], { stdio: "ignore" });
}

/**
 * Main processes of this bundle's app. Copies launched through macOS carry no
 * --t3code-dev-root argument (the bundle adds it in JavaScript), so they are
 * found by executable instead.
 */
function runningDevAppPids() {
  if (hostPlatform === "win32") {
    return [];
  }
  const processes = NodeChildProcess.spawnSync("ps", ["-axo", "pid=,command="], {
    encoding: "utf8",
  });
  const pids = [];
  for (const line of processes.stdout?.split("\n") ?? []) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    const command = match?.[2]?.trim();
    if (command === undefined || !isDevAppMainProcess(command, appExecutablePaths)) continue;
    const pid = Number(match[1]);
    if (pid !== currentApp?.pid) pids.push(pid);
  }
  return pids;
}

/**
 * Stops the instances of this bundle's app that exist now and waits until they
 * are gone. Instances started afterwards, by a newer runner, are left alone.
 */
async function stopRunningDevApps() {
  const targets = runningDevAppPids();
  const signalTargets = (signal) => {
    for (const pid of targets) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
  };
  const anyAlive = () =>
    targets.some((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  signalTargets("SIGTERM");
  const deadline = Date.now() + forcedShutdownTimeoutMs;
  while (anyAlive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (anyAlive()) {
    signalTargets("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function log(message) {
  console.error(`[dev-electron] ${message}`);
}

// Side-by-side dev windows (each with its own T3CODE_DESKTOP_USER_DATA_DIR) keep each other.
const keepOtherDevApps = process.env.T3CODE_DESKTOP_KEEP_OTHER_DEV_APPS === "1";

// Checkout-scoped cleanup; Windows has no pgrep/pkill, as before.
function findDevApps() {
  return hostPlatform === "win32" || keepOtherDevApps
    ? Promise.resolve([])
    : DevAppCleanup.runDevAppCleanup(DevAppCleanup.findDevApps(desktopDir));
}

function terminateDevApps() {
  return hostPlatform === "win32" || keepOtherDevApps
    ? Promise.resolve()
    : DevAppCleanup.runDevAppCleanup(DevAppCleanup.terminateDevApps(desktopDir));
}

function startApp() {
  if (shuttingDown || currentApp !== null) {
    return;
  }

  // src/main.ts hands any copy of the bundle without this marker over to the
  // runner. A bundle built before that check exists would hand over the
  // runner's own app, over and over, so refuse to start one.
  if (!NodeFS.readFileSync(mainBundlePath, "utf8").includes(runnerChildArgument)) {
    console.error(
      "[dev-electron] dist-electron/main.cjs does not know the runner handshake; not launching the app until it is rebuilt.",
    );
    return;
  }
  if (!launchLimiter.tryLaunch()) {
    console.error("[dev-electron] the app was launched too often in a short time; stopping.");
    void shutdown(1);
    return;
  }

  const electronArgs = [
    devSupervisedLaunchFlag,
    ...(remoteDebuggingPort ? [`--remote-debugging-port=${remoteDebuggingPort}`] : []),
    // e.g. --use-mock-keychain, so a test instance never touches the login keychain.
    ...(process.env.T3CODE_DESKTOP_EXTRA_ELECTRON_ARGS?.trim().split(/\s+/).filter(Boolean) ?? []),
  ];
  if (launchedThroughLaunchServices) {
    // LaunchServices launches are not children of this process, so a leftover
    // instance would survive and a second one would pile up beside it.
    if (runningDevAppPids().length > 0) {
      console.error("[dev-electron] a dev app instance is still running; not launching another.");
      return;
    }
    // -n starts a new instance and -W waits for it, so this process lives
    // exactly as long as the app. The app's output goes to a file because
    // LaunchServices does not give it this terminal.
    const app = NodeChildProcess.spawn(
      "open",
      [
        "-n",
        "-W",
        "-a",
        devProtocolClient.appBundlePath,
        "--stdout",
        appLogPath,
        "--stderr",
        appLogPath,
        "--args",
        runnerChildArgument,
        ...electronArgs,
      ],
      { cwd: desktopDir, stdio: "ignore" },
    );
    currentApp = app;
    app.once("error", () => {
      if (currentApp === app) currentApp = null;
    });
    // No restart on exit: a quit app stays quit, and `open` cannot tell a crash
    // from a quit. An edit or a relaunch request starts it again.
    app.once("exit", () => {
      if (currentApp === app) currentApp = null;
    });
    return;
  }
  const launchArgs = [
    runnerChildArgument,
    ...electronArgs,
    `--t3code-dev-root=${desktopDir}`,
    "dist-electron/main.cjs",
  ];
  const electronCommand = resolveElectronLaunchCommand(launchArgs);
  const app = NodeChildProcess.spawn(electronCommand.electronPath, electronCommand.args, {
    cwd: desktopDir,
    env: childEnv,
    stdio: "inherit",
  });

  currentApp = app;
  let settled = false;
  const stableTimer = setTimeout(() => {
    quickExits = 0;
  }, quickExitWindowMs);

  const onUnexpectedEnd = (reason) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(stableTimer);
    if (currentApp === app) {
      currentApp = null;
    }
    if (shuttingDown || expectedExits.has(app) || reason === null) {
      return;
    }
    void restartAfterUnexpectedExit(reason);
  };

  app.once("error", (error) => {
    onUnexpectedEnd(`failed to start (${error?.message ?? error})`);
  });

  app.once("exit", (code, signal) => {
    if (code === devRelaunchExitCode) {
      onUnexpectedEnd(null);
      if (!shuttingDown && !expectedExits.has(app)) {
        quickExits = 0;
        scheduleRestart();
      }
      return;
    }
    const exitedAbnormally = signal !== null || code !== 0;
    onUnexpectedEnd(exitedAbnormally ? `exited (${signal ?? `code ${code}`})` : null);
  });
}

async function restartAfterUnexpectedExit(reason) {
  // The stable timer resets quickExits once an app has run quickExitWindowMs, so a nonzero count
  // here means this app died soon after starting.
  quickExits += 1;
  const generation = rebuildGeneration;
  const holders = await findDevApps();
  // A rebuild during discovery owns the restart now.
  if (generation !== rebuildGeneration || shuttingDown) {
    return;
  }
  const holderNote =
    holders.length > 0
      ? `; T3 Code (Dev) pid ${holders.join(", ")} is still running and holds the single-instance lock`
      : "";
  if (quickExits >= maxQuickExits) {
    log(
      `T3 Code (Dev) ${reason} ${quickExits} times within ${quickExitWindowMs / 1000}s of starting${holderNote}. ` +
        "Not relaunching until the next rebuild.",
    );
    return;
  }
  const delay = quickExitBackoffMs * 2 ** (quickExits - 1);
  log(`T3 Code (Dev) ${reason}${holderNote}; relaunching in ${delay / 1000}s`);
  scheduleRestart(delay);
}

async function stopApp() {
  const app = currentApp;
  if (launchedThroughLaunchServices) {
    // Stopping `open` would not stop the app it launched, so stop the app
    // itself and wait for it, even when `open` has already exited.
    currentApp = null;
    await stopRunningDevApps();
    app?.kill("SIGTERM");
    return;
  }

  if (!app) {
    return;
  }

  currentApp = null;

  expectedExits.add(app);
  const exited =
    app.exitCode !== null || app.signalCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => app.once("exit", resolve));
  app.kill("SIGTERM");
  killChildTreeByPid(app.pid, "TERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise((resolve) => setTimeout(() => resolve(true), forcedShutdownTimeoutMs)),
  ]);
  if (timedOut) {
    killChildTreeByPid(app.pid, "KILL");
    app.kill("SIGKILL");
  }

  // Also catches copies no child handle points at, such as one orphaned by an earlier supervisor.
  await terminateDevApps();
}

function scheduleRestart(delayMs = restartDebounceMs) {
  if (shuttingDown) {
    return;
  }

  if (restartTimer) {
    clearTimeout(restartTimer);
  }

  restartTimer = setTimeout(() => {
    restartTimer = null;
    restartQueue = restartQueue
      .catch(() => undefined)
      .then(async () => {
        await stopApp();
        if (!shuttingDown) {
          startApp();
        }
      });
  }, delayMs);
}

function startWatchers() {
  for (const { directory, files } of watchedDirectories) {
    const watcher = NodeFS.watch(
      NodePath.join(desktopDir, directory),
      { persistent: true },
      (_eventType, filename) => {
        if (typeof filename !== "string" || !files.has(filename)) {
          return;
        }

        // A rebuild may fix whatever made the app exit early, so it gets a fresh set of tries.
        quickExits = 0;
        rebuildGeneration += 1;
        scheduleRestart();
      },
    );

    watchers.push(watcher);
  }
}

function killChildTree(signal) {
  if (hostPlatform === "win32") {
    return;
  }

  NodeChildProcess.spawnSync("pkill", [`-${signal}`, "-P", String(process.pid)], {
    stdio: "ignore",
  });
}

async function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }

  for (const watcher of watchers) {
    watcher.close();
  }

  stopServerWatch("SIGTERM");
  // When the pack watcher restarts this script, the new runner takes over the
  // pid file and the app. Stopping it here could close the app it just started.
  let supersededByNewerRunner = false;
  try {
    const owner = NodeFS.readFileSync(runnerPidPath, "utf8");
    supersededByNewerRunner = owner !== String(process.pid);
    if (!supersededByNewerRunner) {
      NodeFS.rmSync(runnerPidPath);
    }
  } catch {
    // Another runner replaced or removed it.
  }
  if (!(launchedThroughLaunchServices && supersededByNewerRunner)) {
    await stopApp();
  } else {
    currentApp?.kill("SIGTERM");
  }
  killChildTree("TERM");
  await new Promise((resolve) => {
    setTimeout(resolve, childTreeGracePeriodMs);
  });
  killChildTree("KILL");
  stopServerWatch("SIGKILL");

  process.exit(exitCode);
}

// Watchers start after the first cleanup so a rebuild meanwhile cannot run a second cleanup
// that kills the app this one just launched.
if (launchedThroughLaunchServices) {
  await stopRunningDevApps();
} else {
  await terminateDevApps();
}
startApp();
startWatchers();

process.once("SIGINT", () => {
  void shutdown(130);
});
process.once("SIGTERM", () => {
  void shutdown(143);
});
process.once("SIGHUP", () => {
  void shutdown(129);
});
// A parent killed without forwarding a signal leaves us reparented (to a subreaper on Linux, not
// necessarily PID 1), and nothing else would ever stop the restart loop. This only notices the
// death of our direct parent, so vite.config.ts launches us without a shell in between. Windows
// never reparents, and reading process.ppid there snapshots the process table.
if (hostPlatform !== "win32") {
  setInterval(() => {
    if (process.ppid !== parentPid) {
      void shutdown(129);
    }
  }, parentWatchIntervalMs).unref();
}
