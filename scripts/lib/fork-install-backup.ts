// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Host-side helpers for install-fork-desktop.ts, which has no Effect runtime.
/**
 * Restore points for fork installs. Before the installer replaces the app it saves the old app
 * and copies of the data it reads, so `--rollback` can put both back. A newer build may migrate
 * the database in ways the older build can't read, so rolling back the app alone isn't enough.
 * Copies are APFS clones: instant, and they take disk space only as the live files change.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** What a restore point saves, by name inside the point's folder. */
export interface RestoreTargets {
  /** `~/.t3/userdata`: the database, settings and secrets. */
  readonly userdata: string;
  /** `~/.t3/tools`: managed agent runtimes the older build expects. */
  readonly tools: string;
  /** The Electron profile: saved environments, cookies, window state. */
  readonly electronProfile: string;
}

export interface RestorePoint {
  readonly name: string;
  readonly path: string;
  readonly createdAt: string;
  readonly appVersion: string | null;
}

const MANIFEST = "restore-point.json";
const APP_ENTRY = "app";
const PREFIX = "fork-install-";
const DATA_KEYS = ["userdata", "tools", "electronProfile"] as const;

/**
 * Copies a folder as APFS clones on macOS, where `cp -c` takes seconds and no space for an 18 GB
 * folder; Node's copy functions write full copies there. Sockets are skipped, symlinks kept.
 */
function cloneTree(source: string, destination: string, platform: NodeJS.Platform) {
  if (platform === "darwin") {
    const result = NodeChildProcess.spawnSync("cp", ["-c", "-R", "-p", source, destination], {
      encoding: "utf8",
    });
    // A cache file deleted mid-copy is not data worth failing the install over.
    const problems = result.stderr
      .split("\n")
      .filter((line) => line.trim() && !line.endsWith(": No such file or directory"));
    if (result.status !== 0 && problems.length > 0) {
      throw new Error(`cp -c ${source} ${destination} failed: ${problems.join("; ")}`);
    }
    return;
  }
  NodeFS.cpSync(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    filter: (path) => {
      const stat = NodeFS.lstatSync(path);
      return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
    },
  });
}

function makeFoldersWritable(path: string) {
  const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  NodeFS.chmodSync(path, stat.mode | 0o700);
  for (const entry of NodeFS.readdirSync(path)) makeFoldersWritable(NodePath.join(path, entry));
}

/**
 * Deletes a folder, including the read-only folders agent runtimes install their versions into
 * (copied into every restore point), which `rmSync` alone can't empty.
 */
export function removeTree(path: string) {
  try {
    NodeFS.rmSync(path, { recursive: true, force: true });
  } catch {
    makeFoldersWritable(path);
    NodeFS.rmSync(path, { recursive: true, force: true });
  }
}

/** Renames when it can; clones then deletes across volumes. */
function moveTree(source: string, destination: string, platform: NodeJS.Platform) {
  try {
    NodeFS.renameSync(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cloneTree(source, destination, platform);
    removeTree(source);
  }
}

function stamp(now: Date) {
  return now.toISOString().replace(/[:.]/g, "-");
}

/**
 * Saves `targets` and moves `appPath` into a new restore point under `backupsDir`. Call it only
 * while the app is quit, so the database and its WAL are consistent on disk. Missing targets
 * are recorded as absent and restored as absent.
 */
export function createRestorePoint(input: {
  readonly backupsDir: string;
  readonly targets: RestoreTargets;
  readonly appPath: string;
  readonly appVersion: string | null;
  readonly now: Date;
  /** Clones need `cp -c`, so only macOS gets them; elsewhere the copy is a full one. */
  readonly platform: NodeJS.Platform;
}): RestorePoint {
  const { platform } = input;
  const name = `${PREFIX}${stamp(input.now)}`;
  const path = NodePath.join(input.backupsDir, name);
  NodeFS.mkdirSync(path, { recursive: true });
  const saved: Record<string, boolean> = {};
  try {
    for (const key of DATA_KEYS) {
      const source = input.targets[key];
      saved[key] = NodeFS.existsSync(source);
      if (saved[key]) cloneTree(source, NodePath.join(path, key), platform);
    }
  } catch (error) {
    try {
      removeTree(path);
    } catch {
      // The copy's own error says what went wrong; a leftover half copy is only clutter.
    }
    throw error;
  }
  const createdAt = input.now.toISOString();
  saved[APP_ENTRY] = NodeFS.existsSync(input.appPath);
  // The manifest goes first, so a crash while the app moves still leaves a findable point.
  NodeFS.writeFileSync(
    NodePath.join(path, MANIFEST),
    `${JSON.stringify({ createdAt, appVersion: input.appVersion, saved }, null, 2)}\n`,
  );
  // Last, so a failed copy leaves the installed app untouched.
  if (saved[APP_ENTRY]) moveTree(input.appPath, NodePath.join(path, APP_ENTRY), platform);
  return { name, path, createdAt, appVersion: input.appVersion };
}

/** Restore points under `backupsDir`, newest first. Folders without a manifest are incomplete. */
export function listRestorePoints(backupsDir: string): ReadonlyArray<RestorePoint> {
  if (!NodeFS.existsSync(backupsDir)) return [];
  return NodeFS.readdirSync(backupsDir)
    .filter((name) => name.startsWith(PREFIX))
    .flatMap((name) => {
      const path = NodePath.join(backupsDir, name);
      try {
        const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(path, MANIFEST), "utf8"));
        return [{ name, path, createdAt: manifest.createdAt, appVersion: manifest.appVersion }];
      } catch {
        return [];
      }
    })
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** Deletes all but the newest `keep` restore points; each grows as the live data changes. */
export function pruneRestorePoints(backupsDir: string, keep: number): ReadonlyArray<string> {
  const removed = listRestorePoints(backupsDir)
    .slice(keep)
    .map((point) => point.path);
  for (const path of removed) removeTree(path);
  return removed;
}

/**
 * For an install that failed before the new app was running: moves the old app back to
 * `appPath`, replacing any half-copied new one. The point's data copies are then worth nothing,
 * since the live data never changed.
 */
export function returnAppFromPoint(input: {
  readonly point: RestorePoint;
  readonly appPath: string;
  readonly platform: NodeJS.Platform;
}) {
  const savedApp = NodePath.join(input.point.path, APP_ENTRY);
  if (!NodeFS.existsSync(savedApp)) return;
  removeTree(input.appPath);
  moveTree(savedApp, input.appPath, input.platform);
}

/**
 * Puts a restore point's app and data back. What is there now moves to a new folder under
 * `backupsDir` first, so a rollback can itself be undone. The restore point stays intact and
 * can be used again. Call it only while the app is quit.
 */
export function restoreFromPoint(input: {
  readonly point: RestorePoint;
  readonly backupsDir: string;
  readonly targets: RestoreTargets;
  readonly appPath: string;
  readonly now: Date;
  readonly platform: NodeJS.Platform;
}): { readonly asidePath: string } {
  const { platform } = input;
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(input.point.path, MANIFEST), "utf8"),
  ) as { readonly saved: Readonly<Record<string, boolean>> };
  const asidePath = NodePath.join(input.backupsDir, `rolled-back-${stamp(input.now)}`);
  NodeFS.mkdirSync(asidePath, { recursive: true });
  const entries = [
    ...DATA_KEYS.map((key) => [key, input.targets[key]] as const),
    [APP_ENTRY, input.appPath] as const,
  ];
  for (const [key, livePath] of entries) {
    const saved = NodePath.join(input.point.path, key);
    // An entry the point recorded but never received (a crash mid-save) leaves the live one alone.
    if (manifest.saved[key] && !NodeFS.existsSync(saved)) continue;
    if (NodeFS.existsSync(livePath)) moveTree(livePath, NodePath.join(asidePath, key), platform);
    if (manifest.saved[key]) cloneTree(saved, livePath, platform);
  }
  return { asidePath };
}
