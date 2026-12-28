// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console -- Dependency-free host-side installer with no Effect runtime, like setup-worktree.ts.
/** Build this checkout as "T3 Code (Fork)" (own bundle id, no update feed) and install it into
 * /Applications, saving a restore point first. macOS only; flags in docs/operations/06_fork.md.
 * `--rollback [<name>]` undoes an install; `--list-restore-points` lists them. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import {
  classifyAppBinaryProcess,
  describeOutcome,
  formatGrace,
  isInstalledServerRunning,
  parseGrace,
  pgrepMatches,
  readRestartThreads,
  readResumeOutcome,
  readResumeSettings,
  readWorkingTurns,
  runPgrep,
  type RestartThread,
  type ResumeOutcome,
  summarizeOutcomes,
} from "./lib/fork-install-restarts.ts";
import {
  auditRestart,
  readRestartSnapshot,
  restartNudge,
  summarizeAudit,
  type AuditFinding,
  type RestartSnapshot,
} from "./lib/fork-install-audit.ts";
import {
  createRestorePoint,
  listRestorePoints,
  pruneRestorePoints,
  removeTree,
  restoreFromPoint,
  returnAppFromPoint,
  type RestorePoint,
  type RestoreTargets,
} from "./lib/fork-install-backup.ts";
import { startLaunchdJob } from "./lib/fork-install-background.ts";
import { loadRepoEnv } from "./lib/public-config.ts";

const PRODUCT_NAME = "T3 Code (Fork)";
const BUNDLE_ID = "com.t3tools.t3code.fork";
const APPLICATIONS_DIR = "/Applications";
const INSTALLED_APP = NodePath.join(APPLICATIONS_DIR, `${PRODUCT_NAME}.app`);
const USERDATA_DIR = NodePath.join(NodeOS.homedir(), ".t3", "userdata");
const TOOLS_DIR = NodePath.join(NodeOS.homedir(), ".t3", "tools");
const STATE_DB = NodePath.join(USERDATA_DIR, "statev2.sqlite");
const SETTINGS_FILE = NodePath.join(USERDATA_DIR, "settings.json");
const BACKUPS_DIR = NodePath.join(NodeOS.homedir(), ".t3", "backups");
const INSTALL_LOCK = NodePath.join(BACKUPS_DIR, "install.lock");
const RESTORE_TARGETS: RestoreTargets = {
  userdata: USERDATA_DIR,
  tools: TOOLS_DIR,
  electronProfile: NodePath.join(NodeOS.homedir(), "Library/Application Support/t3code-v2"),
};
// Each restore point grows toward a full copy as the live data changes, so keep few.
const RESTORE_POINTS_KEPT = 2;
const BACKGROUND_ROLLBACK_FLAG = "--background-rollback";
// How long after the relaunch to wait for the server to continue the turns the quit cut short.
const RESUME_CHECK_MS = 180_000;
// The restart check first runs this long after the relaunch: the server sends its own notes about
// stopped work within seconds of starting, and an earlier check would tell agents twice.
const FIRST_RESTART_CHECK_MS = 2 * 60_000;
// It runs again this long after the relaunch, to catch continued turns that fail or work that
// never came back.
const FINAL_RESTART_CHECK_MS = 10 * 60_000;
// Database updates run before the relaunched server starts: 48 of them took 9 minutes on a 30 GB
// database. Giving up early skips the checks that restart the agents this install interrupted.
const SERVER_START_WAIT_MS = 30 * 60_000;
const PGREP_ATTEMPTS = 5;
const SERVER_RUNTIME_FILE = NodePath.join(USERDATA_DIR, "server-runtime.json");
const BACKGROUND_INSTALL_FLAG = "--background-install";
const CONNECT_ENV_KEYS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
] as const;

const repoRoot = NodePath.dirname(import.meta.dirname);
const args = process.argv.slice(2);
const launch = !args.includes("--no-launch");
const skipBuild = args.includes("--skip-build");
const buildOnly = args.includes("--build-only");
const allowNoConnect = args.includes("--allow-no-connect");
const installNow = args.includes("--now");
const graceIndex = args.indexOf("--grace");
if (graceIndex !== -1 && !args[graceIndex + 1]) {
  throw new Error("--grace needs minutes, a duration like 90s or 1h, or `forever`.");
}
// Working turns get this long to finish before the install quits the app anyway; the server
// continues the ones it cuts short after the relaunch.
const graceMs = installNow ? 0 : parseGrace(graceIndex === -1 ? undefined : args[graceIndex + 1]);
const backgroundInstall = args.includes(BACKGROUND_INSTALL_FLAG);
const saveRestorePoint = !args.includes("--no-restore-point");
const listOnly = args.includes("--list-restore-points");
const rollbackIndex = args.indexOf("--rollback");
const rollback = rollbackIndex !== -1;
const rollbackName =
  rollback && !args[rollbackIndex + 1]?.startsWith("--") ? args[rollbackIndex + 1] : undefined;
const backgroundRollback = args.includes(BACKGROUND_ROLLBACK_FLAG);
if (skipBuild && buildOnly) {
  throw new Error("--skip-build and --build-only together would do nothing.");
}
const identityIndex = args.indexOf("--identity");
const identityArg = identityIndex === -1 ? undefined : args[identityIndex + 1];
if (identityIndex !== -1 && !identityArg) {
  throw new Error("--identity needs a codesign identity name, or `none`.");
}

function run(
  command: string,
  commandArgs: ReadonlyArray<string>,
  options?: { env?: NodeJS.ProcessEnv },
) {
  const result = NodeChildProcess.spawnSync(command, commandArgs, {
    cwd: repoRoot,
    stdio: "inherit",
    env: options?.env ?? process.env,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${commandArgs.join(" ")} exited with ${result.status ?? "signal"}.`,
    );
  }
}

function capture(command: string, commandArgs: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync(command, commandArgs, {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

function resolveForkVersion(): string {
  const serverPackage = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, "apps/server/package.json"), "utf8"),
  ) as { version: string };
  const sha = capture("git", ["rev-parse", "--short=12", "HEAD"]);
  if (!sha) throw new Error("Could not read the git HEAD commit.");
  const now = new Date();
  const date = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}`;
  return `${serverPackage.version}-fork.${date}.${sha}`;
}

function resolveSigningIdentity(): string | undefined {
  if (identityArg === "none") return undefined;
  if (identityArg) return identityArg;
  const identities = capture("security", ["find-identity", "-v", "-p", "codesigning"]);
  // Password managers such as 1Password only connect to browsers with a Developer ID signature.
  const match =
    /"(Developer ID Application: [^"]+)"/.exec(identities) ??
    /"(Apple Development: [^"]+)"/.exec(identities);
  return match?.[1];
}

const outputDir = NodePath.join(repoRoot, "release", "fork");
const installLog = NodePath.join(outputDir, "install.log");
const rollbackLog = NodePath.join(NodeOS.homedir(), ".t3", "backups", "rollback.log");
const installerPidFile = NodePath.join(outputDir, "install.pid");

// Agent shells inherit the hosting app's runner environment. Clear it for
// both building and launching: macOS `open` forwards ELECTRON_RUN_AS_NODE,
// which makes the installed app exit without opening a window.
const env = { ...process.env };
delete env.T3CODE_DESKTOP_UPDATE_REPOSITORY;
delete env.GITHUB_REPOSITORY;
delete env.ELECTRON_RUN_AS_NODE;
for (const key of Object.keys(env)) {
  if (
    key.startsWith("T3CODE_DESKTOP_") ||
    key.startsWith("T3CODE_DEV_") ||
    key.startsWith("VITE_") ||
    key === "T3CODE_HOME" ||
    key === "T3CODE_PORT" ||
    key === "PORT"
  ) {
    delete env[key];
  }
}

const repoEnv = loadRepoEnv({ baseEnv: env, repoRoot });
if (!repoEnv.T3CODE_CLERK_PUBLISHABLE_KEY?.trim() && !repoEnv.T3CODE_RELAY_URL?.trim()) {
  const exampleEnv = NodeUtil.parseEnv(
    NodeFS.readFileSync(NodePath.join(repoRoot, ".env.example"), "utf8"),
  );
  for (const key of CONNECT_ENV_KEYS) {
    const value = exampleEnv[key]?.trim();
    if (value) env[key] = value;
  }
  console.log("[fork-install] No T3 Connect config in the env or .env; using .env.example");
}
const connectMarkers = ["T3CODE_RELAY_URL", "T3CODE_CLERK_PUBLISHABLE_KEY"].map(
  (key) => env[key]?.trim() || repoEnv[key]?.trim(),
);

// Clerk keys and the relay URL are compiled into the server and web bundles as
// plain strings, so their absence from app.asar means Connect is off.
function assertConnectCompiledIn(builtApp: string) {
  if (allowNoConnect) return;
  const asar = NodeFS.readFileSync(NodePath.join(builtApp, "Contents/Resources/app.asar"));
  if (connectMarkers.every((marker) => marker && asar.includes(marker))) return;
  throw new Error(
    "This build has T3 Connect compiled out, so other devices could only reach it on the " +
      "local network. Build it with this script instead of build-desktop-artifact.ts, or pass " +
      "--allow-no-connect.",
  );
}

if (backgroundInstall || backgroundRollback) {
  const what = backgroundRollback ? "rollback" : "install";
  const log = backgroundRollback ? rollbackLog : installLog;
  process.on("uncaughtException", (error) => {
    console.error(error);
    alert(`${PRODUCT_NAME} ${what} needs attention`, `${error.message}\n\nLog: ${log}`);
    process.exit(1);
  });
} else {
  stopWaitingInstaller();
}

if (listOnly) {
  const points = listRestorePoints(BACKUPS_DIR);
  if (points.length === 0) console.log(`[fork-install] No restore points in ${BACKUPS_DIR}`);
  for (const point of points) {
    console.log(`${point.name}  ${point.appVersion ?? "unknown version"}  ${point.path}`);
  }
  process.exit(0);
}

if (rollback) {
  rollBack();
  process.exit(0);
}

if (!skipBuild) {
  const version = resolveForkVersion();
  NodeFS.rmSync(outputDir, { recursive: true, force: true });
  console.log(`[fork-install] Building ${PRODUCT_NAME} ${version}`);
  run(
    process.execPath,
    [
      NodePath.join(repoRoot, "scripts/build-desktop-artifact.ts"),
      "--platform",
      "mac",
      "--target",
      "dmg",
      "--build-version",
      version,
      "--output-dir",
      outputDir,
    ],
    { env },
  );
}

const zipName = NodeFS.existsSync(outputDir)
  ? NodeFS.readdirSync(outputDir).find((entry) => entry.endsWith(".zip"))
  : undefined;
if (!zipName) {
  throw new Error(`No .zip artifact in ${outputDir}. Run without --skip-build.`);
}

interface ConnectStatus {
  readonly desired: boolean;
  readonly linkMode: string | null;
  readonly reachability:
    | { readonly status: "reachable"; readonly readyConnections: number | null }
    | { readonly status: "unreachable"; readonly reason: string; readonly fix: string }
    | null;
}

function readConnectStatus(installedApp: string): ConnectStatus | null {
  const result = runInstalledCli(["connect", "status", "--json"], {
    app: installedApp,
    timeoutMs: 30_000,
  });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout) as ConnectStatus;
  } catch {
    return null;
  }
}

// The background installer has no terminal, so a thrown error alone lands in a log nobody reads.
function alert(title: string, message: string) {
  NodeChildProcess.spawn(
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      "display alert (item 1 of argv) message (item 2 of argv) as critical",
      "-e",
      "end run",
      title,
      message,
    ],
    { detached: true, stdio: "ignore" },
  ).unref();
}

// The bundle check proves Connect was compiled in, not that the relaunched app
// brought the saved link back. Wait for the tunnel to answer, as other devices
// would see it. A restart takes about a minute: the old server releases the
// tunnel on quit and the new one re-provisions it.
function assertConnectReachable(installedApp: string) {
  console.log("[fork-install] Waiting for T3 Connect to come back up");
  const deadline = Date.now() + 180_000;
  let status: ConnectStatus | null = null;
  while (Date.now() < deadline) {
    status = readConnectStatus(installedApp);
    if (status?.reachability?.status === "reachable") {
      console.log(
        `[fork-install] T3 Connect is reachable (${status.reachability.readyConnections ?? "?"} connections)`,
      );
      return;
    }
    if (status && (!status.desired || status.linkMode !== "managed")) break;
    NodeChildProcess.spawnSync("sleep", ["5"]);
  }
  const detail =
    status === null
      ? "`t3 connect status` did not answer."
      : !status.desired || status.linkMode !== "managed"
        ? "T3 Connect is turned off on this machine. Turn it on in Settings → Connections."
        : status.reachability?.status === "unreachable"
          ? `${status.reachability.reason} Fix: ${status.reachability.fix}`
          : "The tunnel did not report reachable within 3 minutes.";
  throw new Error(
    `${PRODUCT_NAME} is installed and running, but other devices cannot reach it. ${detail} ` +
      "Pass --allow-no-connect to skip this check.",
  );
}

// pgrep reads its pattern as a regex, where "(Fork)" never matches the literal
// path. -a keeps the app's processes visible when an agent inside it runs this,
// and -l with -f prints each match as "<pid> <full command line>".
function appBinaryProcesses(): ReadonlyArray<{
  readonly pid: number;
  readonly command: string;
  readonly kind: "app" | "tool";
}> {
  const pattern = `${INSTALLED_APP}/Contents/MacOS/`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let lines: ReadonlyArray<string> | null = null;
  let failure = "";
  // A failed pgrep is usually a passing hiccup while agents start and stop many processes.
  for (let attempt = 1; lines === null && attempt <= PGREP_ATTEMPTS; attempt++) {
    if (attempt > 1) NodeChildProcess.spawnSync("sleep", ["1"]);
    const result = runPgrep(pattern);
    lines = pgrepMatches(result.status, result.stdout);
    failure = result.failure;
  }
  if (lines === null) {
    throw new Error(`Could not tell whether ${PRODUCT_NAME} is running (pgrep ${failure}).`);
  }
  return lines.flatMap((line) => {
    const match = /^(\d+) (.*)$/.exec(line);
    if (!match) return [];
    const kind = classifyAppBinaryProcess(match[2]!, INSTALLED_APP, TOOLS_DIR);
    return kind === null ? [] : [{ pid: Number(match[1]), command: match[2]!, kind }];
  });
}

function appIsRunning(): boolean {
  return appBinaryProcesses().some((process) => process.kind === "app");
}

/** Tool daemons outlive the app on its binary; stop them before it is replaced. The app starts them again. */
function stopToolDaemons() {
  for (const tool of appBinaryProcesses()) {
    if (tool.kind !== "tool") continue;
    console.log(`[fork-install] Stopping T3 tool process ${tool.pid}: ${tool.command}`);
    try {
      process.kill(tool.pid, "SIGTERM");
    } catch {
      // It already exited.
    }
  }
}

function workingAgentTurns(): ReadonlyArray<string> {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(STATE_DB, { readOnly: true });
  } catch (error) {
    throw new Error(
      `Could not read agent turns from ${STATE_DB} (${String(error)}). Pass --now to install anyway.`,
      { cause: error },
    );
  }
  try {
    return readWorkingTurns(db);
  } finally {
    db.close();
  }
}

// Two quiet checks in a row, because a finished turn can hand straight to a queued one. After
// `limitMs` the install goes ahead anyway; null waits for as long as it takes.
function waitUntilNoAgentIsWorking(limitMs: number | null) {
  const deadline = limitMs === null ? Number.POSITIVE_INFINITY : Date.now() + limitMs;
  let quietChecks = 0;
  let reported = "";
  while (quietChecks < 2) {
    if (!appIsRunning()) {
      console.log(`[fork-install] ${PRODUCT_NAME} is not running`);
      return;
    }
    const working = workingAgentTurns();
    quietChecks = working.length === 0 ? quietChecks + 1 : 0;
    if (working.length > 0 && Date.now() >= deadline) {
      console.log(
        `[fork-install] ${formatGrace(limitMs)} grace is up with ${working.length} working agent turn(s); ` +
          "installing anyway. The app continues them after it relaunches.",
      );
      return;
    }
    const summary = working.join(", ");
    if (working.length > 0 && summary !== reported) {
      console.log(`[fork-install] Waiting on ${working.length} working agent turn(s): ${summary}`);
    }
    reported = summary;
    if (quietChecks < 2) NodeChildProcess.spawnSync("sleep", ["5"]);
  }
  console.log("[fork-install] No agent turn is working");
}

interface RestartRecord {
  readonly path: string;
  readonly quitAt: string;
  readonly threads: ReadonlyArray<RestartThread>;
  /** Background work, delegated tasks, questions and watches at the quit; null if unreadable. */
  readonly snapshot: RestartSnapshot | null;
  /** Filled in after the relaunch. */
  checked?: ReadonlyArray<RestartThread & { readonly outcome: ResumeOutcome }>;
  readonly audits: Array<{
    readonly pass: "first" | "final";
    readonly at: string;
    readonly findings: ReadonlyArray<AuditFinding>;
  }>;
  /** Threads already sent a message about what the restart took, so none gets two. */
  readonly nudged: Array<{
    readonly threadId: string;
    readonly area: string;
    readonly detail: string;
    readonly sent: boolean;
  }>;
}

function writeRestartRecord(record: RestartRecord) {
  const { path: _path, ...contents } = record;
  NodeFS.writeFileSync(record.path, `${JSON.stringify(contents, null, 2)}\n`);
}

function readSettingsFile(): unknown {
  try {
    return JSON.parse(NodeFS.readFileSync(SETTINGS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function threadLabel(thread: RestartThread) {
  return `"${thread.title}"${thread.projectTitle ? ` (${thread.projectTitle})` : ""}`;
}

/**
 * Writes the threads the quit is about to interrupt next to install.log, so a cut turn can be
 * found and checked afterwards. Reading never blocks the install.
 */
function recordRestart(): RestartRecord | null {
  let threads: ReadonlyArray<RestartThread>;
  let snapshot: RestartSnapshot | null = null;
  try {
    const db = new NodeSqlite.DatabaseSync(STATE_DB, { readOnly: true });
    try {
      threads = readRestartThreads(db, readResumeSettings(readSettingsFile()), Date.now());
      try {
        snapshot = readRestartSnapshot(db);
      } catch (error) {
        console.log(
          `[fork-install] Could not record background work and watches: ${String(error)}`,
        );
      }
    } finally {
      db.close();
    }
  } catch (error) {
    console.log(`[fork-install] Could not record working threads: ${String(error)}`);
    return null;
  }
  const quitAt = new Date().toISOString();
  const path = NodePath.join(outputDir, `restart-${quitAt.replace(/[:.]/g, "-")}.json`);
  const record: RestartRecord = { path, quitAt, threads, snapshot, audits: [], nudged: [] };
  if (threads.length === 0 && !snapshotHasEntries(snapshot)) return record;
  writeRestartRecord(record);
  if (snapshot && snapshotHasEntries(snapshot)) {
    console.log(
      `[fork-install] Also recorded ${snapshot.backgroundWork.length} thread(s) with background work, ` +
        `${snapshot.delegatedTasks.length} delegated task(s), ${snapshot.questions.length} question(s) to you, ` +
        `${snapshot.prWatches.length} PR watch(es) and ${snapshot.commandWatches.length} command watch(es)`,
    );
  }
  for (const thread of threads) {
    const state = thread.waitingOnUser
      ? "waiting on you, keeps its question"
      : thread.expectedResume === "yes"
        ? "cut short, will be continued"
        : `cut short, will not be continued (${thread.expectedResume})`;
    console.log(`[fork-install] ${threadLabel(thread)}: ${state}`);
  }
  console.log(`[fork-install] Recorded in ${path}`);
  return record;
}

function snapshotHasEntries(snapshot: RestartSnapshot | null): boolean {
  return snapshot !== null && Object.values(snapshot).some((entries) => entries.length > 0);
}

function readOutcomes(threads: ReadonlyArray<RestartThread>): ReadonlyArray<ResumeOutcome> | null {
  try {
    const db = new NodeSqlite.DatabaseSync(STATE_DB, { readOnly: true });
    try {
      return threads.map((thread) => readResumeOutcome(db, thread));
    } finally {
      db.close();
    }
  } catch {
    // The relaunched server may hold the database while it migrates; try again.
    return null;
  }
}

/** After the relaunch, waits for the server to continue each cut turn and reports what it did. */
function reportResumes(record: RestartRecord) {
  const cut = record.threads.filter((thread) => !thread.waitingOnUser);
  if (cut.length === 0) return;
  console.log(`[fork-install] Checking that the app continues ${cut.length} cut turn(s)`);
  const deadline = Date.now() + RESUME_CHECK_MS;
  let outcomes: ReadonlyArray<ResumeOutcome> | null = null;
  while (Date.now() < deadline) {
    NodeChildProcess.spawnSync("sleep", ["5"]);
    outcomes = readOutcomes(cut) ?? outcomes;
    if (outcomes && outcomes.every((outcome) => outcome.kind !== "pending")) break;
  }
  if (!outcomes) {
    console.log(`[fork-install] Could not read the database to check the cut turns.`);
    return;
  }
  const checked = cut.map((thread, index) => ({ ...thread, outcome: outcomes[index]! }));
  record.checked = checked;
  writeRestartRecord(record);
  for (const thread of checked) {
    console.log(`[fork-install] ${threadLabel(thread)}: ${describeOutcome(thread.outcome)}`);
    if (thread.outcome.kind === "not resumed" || thread.outcome.kind === "failed") {
      console.log(
        `[fork-install]   continue it yourself: t3 thread send ${thread.threadId} "Continue where you left off."`,
      );
    }
  }
  const summary = summarizeOutcomes(checked.map((thread) => thread.outcome));
  console.log(`[fork-install] Cut turns: ${summary}`);
  notify(`${PRODUCT_NAME} updated`, `Cut turns: ${summary}. Details: ${record.path}`);
}

/**
 * Checks that everything the quit stopped came back or that its agent was told. The first pass only
 * logs, since the server may still be sending its own notes; the final pass messages each agent
 * left in the dark and notifies only when something is still wrong.
 */
function checkRestart(record: RestartRecord, pass: "first" | "final", version: string) {
  if (record.snapshot === null) return;
  // A newer install may have quit the app since; its own check covers that restart, and a CLI
  // started while the app is closed could hold the database and stop the relaunch.
  if (!installedServerIsUp(version) || installerIsRunning()) {
    console.log(`[fork-install] Skipped the ${pass} restart check: the app restarted again since`);
    return;
  }
  let findings: ReadonlyArray<AuditFinding> | null = null;
  for (let attempt = 0; attempt < 6 && findings === null; attempt++) {
    try {
      const db = new NodeSqlite.DatabaseSync(STATE_DB, { readOnly: true });
      try {
        findings = auditRestart(db, {
          snapshot: record.snapshot,
          quitAt: record.quitAt,
          cutRuns: record.threads
            .filter((thread) => !thread.waitingOnUser)
            .map((thread) => ({ runId: thread.runId, runStatus: thread.runStatus })),
          nowMs: Date.now(),
        });
      } finally {
        db.close();
      }
    } catch (error) {
      // The server may hold the database for a moment; try again.
      if (attempt === 5)
        console.log(`[fork-install] Could not run the restart check: ${String(error)}`);
      else NodeChildProcess.spawnSync("sleep", ["5"]);
    }
  }
  if (findings === null) return;
  record.audits.push({ pass, at: new Date().toISOString(), findings });
  const problems = findings.filter((finding) => !finding.ok);
  const quitAtLabel = `${new Date(record.quitAt).toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
  })} ET`;
  for (const finding of problems) {
    console.log(
      `[fork-install] Restart check: ${finding.area}, "${finding.title}": ${finding.detail}`,
    );
    if (pass !== "final") continue;
    const message = restartNudge(finding, quitAtLabel);
    if (message === null || finding.threadId === null) continue;
    const threadId = finding.threadId;
    if (
      record.nudged.some(
        (sent) =>
          sent.threadId === threadId &&
          sent.area === finding.area &&
          sent.detail === finding.detail,
      )
    )
      continue;
    const sent = sendToThread(threadId, message);
    record.nudged.push({ threadId, area: finding.area, detail: finding.detail, sent });
    console.log(
      sent
        ? `[fork-install]   told the agent in that thread`
        : `[fork-install]   could not message that thread; tell it yourself: t3 thread send ${threadId} -`,
    );
  }
  writeRestartRecord(record);
  const summary = summarizeAudit(findings);
  console.log(`[fork-install] Restart check (${pass}): ${summary}`);
  if (pass === "final" && problems.length > 0) {
    notify(`${PRODUCT_NAME} restart check`, `${summary}. Details: ${record.path}`);
  }
}

/** Messages a thread through the installed app's own CLI; a busy thread gets it as its next turn. */
function sendToThread(threadId: string, message: string): boolean {
  return runInstalledCli(["thread", "send", threadId, "-"], { input: message }).status === 0;
}

/** Runs the installed app's bundled `t3` CLI, with the dev-only variables already stripped. */
function runInstalledCli(
  cliArgs: ReadonlyArray<string>,
  options: { readonly app?: string; readonly input?: string; readonly timeoutMs?: number } = {},
) {
  const app = options.app ?? INSTALLED_APP;
  return NodeChildProcess.spawnSync(
    NodePath.join(app, "Contents/MacOS", PRODUCT_NAME),
    [NodePath.join(app, "Contents/Resources/app.asar/apps/server/dist/bin.mjs"), ...cliArgs],
    {
      encoding: "utf8",
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: options.timeoutMs ?? 60_000,
      ...(options.input === undefined ? {} : { input: options.input }),
    },
  );
}

function installerIsRunning(): boolean {
  if (!NodeFS.existsSync(INSTALL_LOCK)) return false;
  const holder = NodeFS.readFileSync(INSTALL_LOCK, "utf8").trim();
  return (
    /^\d+$/.test(holder) &&
    holder !== String(process.pid) &&
    capture("ps", ["-p", holder, "-o", "command="]).includes("install-fork-desktop.ts")
  );
}

function installedServerIsUp(version: string): boolean {
  const runtime = NodeFS.existsSync(SERVER_RUNTIME_FILE)
    ? NodeFS.readFileSync(SERVER_RUNTIME_FILE, "utf8")
    : null;
  return isInstalledServerRunning(runtime, version, processIsAlive);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function notify(title: string, message: string) {
  NodeChildProcess.spawn(
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      title,
      message,
    ],
    { detached: true, stdio: "ignore" },
  ).unref();
}

/** A newer run replaces an installer still waiting from an earlier one. */
function stopWaitingInstaller() {
  if (!NodeFS.existsSync(installerPidFile)) return;
  const pid = Number(NodeFS.readFileSync(installerPidFile, "utf8"));
  NodeFS.rmSync(installerPidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0) return;
  // Check the command, so a process that reused the pid is left alone.
  if (!capture("ps", ["-p", String(pid), "-o", "command="]).includes(import.meta.filename)) {
    console.log(
      `[fork-install] The installer waiting from an earlier run (pid ${pid}) was stopped before it installed anything`,
    );
    return;
  }
  process.kill(pid, "SIGTERM");
  console.log(
    `[fork-install] Stopped the installer still waiting from an earlier run (pid ${pid})`,
  );
}

/**
 * Quitting the app ends every agent session and terminal inside it, including
 * one running this script, which could die between removing the old app and
 * copying the new one. A launchd job outlives the quit, and without --now it
 * also waits out the turn of the agent that started it.
 */
function installInBackground() {
  const forwarded = args.filter((arg) => arg !== "--skip-build");
  const pid = startLaunchdJob({
    name: `${BUNDLE_ID}.install`,
    command: [
      process.execPath,
      import.meta.filename,
      "--skip-build",
      BACKGROUND_INSTALL_FLAG,
      ...forwarded,
    ],
    cwd: repoRoot,
    env,
    log: installLog,
  });
  console.log(
    graceMs === 0
      ? `[fork-install] Installing from a background process (pid ${pid}).`
      : `[fork-install] ${PRODUCT_NAME} is running, so a background process (pid ${pid}) ` +
          "installs it once no agent turn is working" +
          (graceMs === null ? "" : `, or after ${formatGrace(graceMs)} at most`) +
          ". Turns waiting on your answer do not hold it up, and the app continues any it cuts short.",
  );
  console.log(`[fork-install] Log: ${installLog}. Cancel: kill ${pid}.`);
}

function waitForAppExit(ms: number): boolean {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && appIsRunning()) {
    NodeChildProcess.spawnSync("sleep", ["0.5"]);
  }
  return !appIsRunning();
}

/**
 * An app that has run for days has refused AppleScript's quit (-128) without starting its
 * shutdown. SIGTERM runs the same clean shutdown, and a second one after its 10-second stall
 * threshold exits. Only the main process gets it; the shutdown stops the app's children.
 */
function quitRunningApp() {
  console.log(`[fork-install] Quitting the running ${PRODUCT_NAME}`);
  const asked = NodeChildProcess.spawnSync(
    "osascript",
    [
      "-e",
      `if application id "${BUNDLE_ID}" is running then tell application id "${BUNDLE_ID}" to quit`,
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
  if (asked.status !== 0) {
    console.log(`[fork-install] ${PRODUCT_NAME} refused the quit request`);
  }
  if (waitForAppExit(asked.status === 0 ? 15_000 : 0)) return;
  const mainCommand = `${INSTALLED_APP}/Contents/MacOS/${PRODUCT_NAME}`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const main = appBinaryProcesses().find((candidate) => candidate.command === mainCommand);
    if (!main) break;
    console.log(`[fork-install] Sending SIGTERM to ${PRODUCT_NAME} (pid ${main.pid})`);
    try {
      process.kill(main.pid, "SIGTERM");
    } catch {
      // It already exited.
    }
    if (waitForAppExit(15_000)) return;
  }
  throw new Error(`${PRODUCT_NAME} did not quit; leaving the installed app in place.`);
}

function installedAppVersion(): string | null {
  const version = capture("defaults", [
    "read",
    NodePath.join(INSTALLED_APP, "Contents/Info.plist"),
    "CFBundleShortVersionString",
  ]);
  return version || null;
}

/**
 * Puts back the app and data from a restore point. Quitting the app ends every agent shell in
 * it, so when it is running the rollback moves to a launchd job, like an install.
 */
function rollBack() {
  const points = listRestorePoints(BACKUPS_DIR);
  const point = rollbackName
    ? points.find((candidate) => candidate.name === rollbackName)
    : points[0];
  if (!point) {
    throw new Error(
      rollbackName
        ? `No restore point named ${rollbackName}; see --list-restore-points.`
        : `No restore points in ${BACKUPS_DIR}.`,
    );
  }
  if (!backgroundRollback && appIsRunning()) {
    NodeFS.mkdirSync(BACKUPS_DIR, { recursive: true });
    const forwarded = args.filter((arg) => arg !== "--rollback" && arg !== rollbackName);
    const pid = startLaunchdJob({
      name: `${BUNDLE_ID}.rollback`,
      command: [
        process.execPath,
        import.meta.filename,
        "--rollback",
        point.name,
        BACKGROUND_ROLLBACK_FLAG,
        ...forwarded,
      ],
      cwd: repoRoot,
      env,
      log: rollbackLog,
    });
    console.log(
      `[fork-install] Rolling back to ${point.name} (${point.appVersion ?? "unknown version"}) ` +
        `from a background process (pid ${pid}); it quits ${PRODUCT_NAME} now. Log: ${rollbackLog}`,
    );
    return;
  }
  console.log(
    `[fork-install] Rolling back to ${point.name} (${point.appVersion ?? "unknown version"})`,
  );
  if (appIsRunning()) quitRunningApp();
  stopToolDaemons();
  const { asidePath } = restoreFromPoint({
    point,
    backupsDir: BACKUPS_DIR,
    targets: RESTORE_TARGETS,
    appPath: INSTALLED_APP,
    now: new Date(),
    platform: "darwin",
  });
  console.log(
    `[fork-install] Restored. The app and data you rolled back from are in ${asidePath}; ` +
      "delete that folder once you no longer need it.",
  );
  if (launch) run("open", ["-a", INSTALLED_APP], { env });
  notify(`${PRODUCT_NAME} rolled back`, `Back on ${point.appVersion ?? point.name}.`);
}

/**
 * `t3 connect status` runs pending database updates itself while no server owns the T3 home,
 * holding the lock the relaunched app needs; the app then refuses to start. So nothing calls
 * the CLI until the new build's server is up.
 */
function waitForInstalledServer(): string {
  const version = installedAppVersion();
  if (version === null) throw new Error(`Could not read the version of ${INSTALLED_APP}.`);
  console.log(`[fork-install] Waiting for the ${version} server to start`);
  const deadline = Date.now() + SERVER_START_WAIT_MS;
  while (Date.now() < deadline) {
    if (installedServerIsUp(version)) {
      console.log("[fork-install] The server is up");
      return version;
    }
    NodeChildProcess.spawnSync("sleep", ["2"]);
  }
  throw new Error(
    `${PRODUCT_NAME} ${version} is installed, but its server did not start within ` +
      `${SERVER_START_WAIT_MS / 60_000} minutes. Check the app, or roll back with --rollback.`,
  );
}

/**
 * A failed install would otherwise leave the Mac with no T3 at all, and no agent running to
 * notice, until someone opens it by hand.
 */
function putBackOldApp(point: RestorePoint | null, reopen: boolean) {
  // Each step runs even when the one before it fails, so a stuck backup never blocks the reopen.
  const attempt = (what: string, step: () => void) => {
    try {
      step();
    } catch (error) {
      console.error(`[fork-install] Could not ${what}:`, error);
    }
  };
  let appBack = false;
  if (point) {
    attempt("put the old app back", () => {
      returnAppFromPoint({ point, appPath: INSTALLED_APP, platform: "darwin" });
      appBack = true;
    });
  }
  if (reopen) {
    attempt("reopen the old app", () => {
      run("open", ["-a", INSTALLED_APP], { env });
      console.log(`[fork-install] Reopened the old ${PRODUCT_NAME}`);
    });
  }
  // Until the old app is back in place, the point holds its only copy.
  if (point && appBack) attempt("delete the unused restore point", () => removeTree(point.path));
}

/**
 * One installer at a time replaces the app, whichever checkout started it: two at once could
 * each move the other's app aside.
 */
function holdInstallLock(): () => void {
  NodeFS.mkdirSync(BACKUPS_DIR, { recursive: true });
  let reported = false;
  for (;;) {
    try {
      NodeFS.writeFileSync(INSTALL_LOCK, String(process.pid), { flag: "wx" });
      return () => NodeFS.rmSync(INSTALL_LOCK, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = NodeFS.existsSync(INSTALL_LOCK)
      ? NodeFS.readFileSync(INSTALL_LOCK, "utf8").trim()
      : "";
    const holderIsInstalling =
      /^\d+$/.test(holder) &&
      capture("ps", ["-p", holder, "-o", "command="]).includes("install-fork-desktop.ts");
    if (!holderIsInstalling) {
      NodeFS.rmSync(INSTALL_LOCK, { force: true });
      continue;
    }
    if (!reported) console.log(`[fork-install] Waiting for the install in pid ${holder} to end`);
    reported = true;
    NodeChildProcess.spawnSync("sleep", ["5"]);
  }
}

/** Runs once the new app is up: an old backup that won't delete is no reason to fail. */
function pruneOlderRestorePoints() {
  try {
    for (const removed of pruneRestorePoints(BACKUPS_DIR, RESTORE_POINTS_KEPT)) {
      console.log(`[fork-install] Removed an older restore point: ${removed}`);
    }
  } catch (error) {
    console.error("[fork-install] Could not remove an older restore point:", error);
  }
}

interface Relaunch {
  readonly restart: RestartRecord;
  readonly atMs: number;
  readonly version: string;
}

function installBuiltApp(builtApp: string): Relaunch | null {
  const identity = resolveSigningIdentity();
  if (identity) {
    console.log(`[fork-install] Signing with "${identity}"`);
    run("codesign", ["--force", "--deep", "--sign", identity, builtApp]);
  } else {
    console.log("[fork-install] No signing identity; keeping the ad-hoc signature.");
  }
  const releaseInstallLock = holdInstallLock();
  try {
    return replaceInstalledApp(builtApp);
  } finally {
    releaseInstallLock();
  }
}

/** Runs after the install lock is released and the unpacked app deleted, so neither waits on it. */
function checkRestartTwice(relaunch: Relaunch) {
  sleepUntil(relaunch.atMs + FIRST_RESTART_CHECK_MS);
  checkRestart(relaunch.restart, "first", relaunch.version);
  console.log(`[fork-install] Checking the restart again ten minutes after the relaunch`);
  sleepUntil(relaunch.atMs + FINAL_RESTART_CHECK_MS);
  checkRestart(relaunch.restart, "final", relaunch.version);
}

function sleepUntil(atMs: number) {
  const waitMs = atMs - Date.now();
  if (waitMs > 0) NodeChildProcess.spawnSync("sleep", [String(Math.ceil(waitMs / 1_000))]);
}

/** Replaces the app; returns the restart it caused once the new app is up, if there is any to check. */
function replaceInstalledApp(builtApp: string): Relaunch | null {
  let restart: RestartRecord | null = null;
  let point: RestorePoint | null = null;
  const replacing = NodeFS.existsSync(INSTALLED_APP);
  const wasRunning = replacing && appIsRunning();
  if (wasRunning) restart = recordRestart();
  try {
    if (replacing) {
      quitRunningApp();
      stopToolDaemons();
      if (saveRestorePoint) {
        point = createRestorePoint({
          backupsDir: BACKUPS_DIR,
          targets: RESTORE_TARGETS,
          appPath: INSTALLED_APP,
          appVersion: installedAppVersion(),
          now: new Date(),
          platform: "darwin",
        });
        console.log(
          `[fork-install] Saved the old app and your data in ${point.path}. ` +
            `Undo this install with: vp run fork:install --rollback ${point.name}`,
        );
      } else {
        NodeFS.rmSync(INSTALLED_APP, { recursive: true, force: true });
      }
    }
    run("ditto", [builtApp, INSTALLED_APP]);
    console.log(`[fork-install] Installed ${INSTALLED_APP}`);
    if (launch) run("open", ["-a", INSTALLED_APP], { env });
  } catch (error) {
    if (replacing) putBackOldApp(point, wasRunning);
    throw error;
  }

  if (launch) {
    const version = waitForInstalledServer();
    const relaunchedAtMs = Date.now();
    if (restart) reportResumes(restart);
    if (!allowNoConnect) assertConnectReachable(INSTALLED_APP);
    if (point) pruneOlderRestorePoints();
    if (
      restart?.snapshot &&
      (snapshotHasEntries(restart.snapshot) ||
        restart.threads.some((thread) => !thread.waitingOnUser))
    ) {
      return { restart, atMs: relaunchedAtMs, version };
    }
    return null;
  }
  if (restart?.threads.some((thread) => !thread.waitingOnUser)) {
    console.log("[fork-install] The app continues the cut turns when it next launches.");
  }
  if (point) pruneOlderRestorePoints();
  return null;
}

if (backgroundInstall && graceMs !== 0) {
  // The run that started this job can't write it: the wait can be over before that run would.
  NodeFS.writeFileSync(installerPidFile, String(process.pid));
  waitUntilNoAgentIsWorking(graceMs);
}
// A later run stops a waiting installer with SIGTERM; once installing, stopping it could leave
// the old app moved out and the new one not yet in.
if (backgroundInstall) {
  process.on("SIGTERM", () => {
    console.log("[fork-install] Ignored a stop request: the install has started");
  });
  if (
    NodeFS.existsSync(installerPidFile) &&
    NodeFS.readFileSync(installerPidFile, "utf8").trim() === String(process.pid)
  ) {
    NodeFS.rmSync(installerPidFile, { force: true });
  }
}

const extractDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-fork-install-"));
let relaunch: Relaunch | null = null;
try {
  run("ditto", ["-x", "-k", NodePath.join(outputDir, zipName), extractDir]);
  const appName = NodeFS.readdirSync(extractDir).find((entry) => entry.endsWith(".app"));
  if (!appName) throw new Error(`${zipName} did not contain an .app bundle.`);
  if (appName !== `${PRODUCT_NAME}.app`) {
    throw new Error(
      `Built ${appName}, expected ${PRODUCT_NAME}.app. Is the version a -fork. version?`,
    );
  }
  const builtApp = NodePath.join(extractDir, appName);
  assertConnectCompiledIn(builtApp);
  if (buildOnly) {
    console.log(`[fork-install] Built ${NodePath.join(outputDir, zipName)}; not installing`);
  } else if (!backgroundInstall && appIsRunning()) {
    installInBackground();
  } else {
    relaunch = installBuiltApp(builtApp);
  }
} finally {
  NodeFS.rmSync(extractDir, { recursive: true, force: true });
}
if (relaunch) checkRestartTwice(relaunch);
