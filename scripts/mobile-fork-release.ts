#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Release tooling drives eas-cli and xcodebuild as subprocesses.

// T3 Fork TestFlight builds (`testflight`), installs straight onto your phone (`phone`),
// over-the-air updates (`update`, `fingerprint`), and simulator builds for testing (`simulator`).
// An update reaches only builds with its native fingerprint, which hashes the app config, so both
// run with apps/mobile/fork-release.env and without the shell's app-config variables.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { testFlightExport } from "./lib/fork-testflight.ts";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const MOBILE_ROOT = NodePath.join(REPO_ROOT, "apps/mobile");
const RELEASE_ENV_FILE = NodePath.join(MOBILE_ROOT, "fork-release.env");
// One tag per TestFlight build: <prefix>/<fingerprint>/<build number>.
const BUILD_TAG_PREFIX = "fork-ios-testflight";
const STATUS_TAG_PREFIX = "fork-ios-status";
const EAS_CLI = "eas-cli@27.10.0";

// Inherited variables that feed app.config.ts, fingerprint.config.js or the commit stamp.
const APP_CONFIG_VARIABLE =
  /^(T3_|T3CODE_|EXPO_PUBLIC_|VITE_|EAS_BUILD_|APP_VARIANT$|MOBILE_VERSION_POLICY$)/;

export function releaseEnvironment(
  inherited: NodeJS.ProcessEnv,
  releaseFile: string,
): NodeJS.ProcessEnv {
  const kept = Object.entries(inherited).filter(([name]) => !APP_CONFIG_VARIABLE.test(name));
  return {
    ...Object.fromEntries(kept),
    // Neither the repo-root env files nor Expo's apps/mobile ones may reach the config.
    T3CODE_IGNORE_ENV_FILES: "1",
    EXPO_NO_DOTENV: "1",
    ...NodeUtil.parseEnv(releaseFile),
  };
}

function loadReleaseEnvironment(): NodeJS.ProcessEnv {
  return releaseEnvironment(NodeProcess.env, NodeFS.readFileSync(RELEASE_ENV_FILE, "utf8"));
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly capture?: boolean;
    // Command failures are sent to the phone. Keep Apple account details out of those messages.
    readonly privateArgs?: ReadonlyArray<string>;
  } = {},
): string {
  const result = NodeChildProcess.spawnSync(command, [...args, ...(options.privateArgs ?? [])], {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? NodeProcess.env,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "inherit"] : "inherit",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  }
  return result.stdout ?? "";
}

function fingerprint(env: NodeJS.ProcessEnv): string {
  const output = run("npx", ["expo-updates", "fingerprint:generate", "--platform", "ios"], {
    cwd: MOBILE_ROOT,
    env,
    capture: true,
  });
  const { hash } = JSON.parse(output.slice(output.indexOf("{"))) as { hash?: unknown };
  if (typeof hash !== "string" || hash.length === 0) throw new Error("No fingerprint hash.");
  return hash;
}

/** Build numbers of the TestFlight builds with this fingerprint, from the tags on origin. */
function buildsWithFingerprint(hash: string): string[] {
  return run("git", ["ls-remote", "--tags", "origin", `refs/tags/${BUILD_TAG_PREFIX}/${hash}/*`], {
    capture: true,
  })
    .split("\n")
    .flatMap((line) => line.match(/\/([0-9]+)$/)?.[1] ?? []);
}

function update(env: NodeJS.ProcessEnv): void {
  if (!NodeProcess.env.EXPO_TOKEN) throw new Error("EXPO_TOKEN is not set.");
  const hash = fingerprint(env);
  const builds = buildsWithFingerprint(hash);
  const message = `${run("git", ["log", "-1", "--pretty=%s"], { capture: true }).trim().slice(0, 120)} (${run("git", ["rev-parse", "--short=9", "HEAD"], { capture: true }).trim()})`;
  run(
    "npx",
    [
      "--yes",
      EAS_CLI,
      "update",
      "--channel",
      env.T3CODE_MOBILE_UPDATE_CHANNEL ?? "",
      // Required non-interactively; the project defines no EAS environment variables.
      "--environment",
      "production",
      "--platform",
      "ios",
      "--message",
      message,
      "--non-interactive",
    ],
    { cwd: MOBILE_ROOT, env },
  );
  const summary =
    builds.length > 0
      ? `Published to TestFlight build ${builds.join(", ")} (fingerprint \`${hash}\`).`
      : `Published for fingerprint \`${hash}\`, but no TestFlight build has it: this change touched native code. Run \`node scripts/mobile-fork-release.ts testflight\` on a Mac.`;
  NodeProcess.stdout.write(`${summary}\n`);
  if (NodeProcess.env.GITHUB_STEP_SUMMARY) {
    NodeFS.appendFileSync(NodeProcess.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}

/** UTC minutes, so numbers keep rising across DST and stay above the earlier local-time ones. */
function buildNumber(now: Date): string {
  return now.toISOString().slice(0, 16).replace(/[-T:]/g, "");
}

/** A TestFlight build of the checked-out commit, archived on this Mac. */
interface Build {
  readonly hash: string;
  readonly number: string;
  readonly archive: string;
}

function testflight(env: NodeJS.ProcessEnv): void {
  withReleaseLock("fail", () => {
    requireCleanCheckout();
    // CI fingerprints a fresh install from the lockfile; a stale node_modules here would not match.
    run("vp", ["i", "--frozen-lockfile", "--", "--yes"]);
    shipToTestFlight(env);
  });
}

function requireCleanCheckout(): void {
  // Untracked files such as a new module or patch would change this build's fingerprint but not CI's.
  if (run("git", ["status", "--porcelain"], { capture: true }).trim()) {
    throw new Error(
      "Commit, stash or remove changes first: the build and its tag name this commit.",
    );
  }
}

function shipToTestFlight(env: NodeJS.ProcessEnv): Build {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-release-"));
  try {
    return archiveAndUpload(env, scratch);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

const MISSING_WORKSPACE = Symbol("missing Xcode workspace");

function archiveAndUpload(env: NodeJS.ProcessEnv, scratch: string): Build {
  const home = NodeOS.homedir();
  const settings = NodePath.join(home, ".config/t3-fork-phone/testflight.env");
  const upload = testFlightExport(
    env,
    home,
    NodeFS.existsSync(settings)
      ? NodeUtil.parseEnv(NodeFS.readFileSync(settings, "utf8"))
      : undefined,
  );
  const hash = fingerprint(env);
  const number = buildNumber(new Date());
  const ios = NodePath.join(MOBILE_ROOT, "ios");
  run("npx", ["expo", "prebuild", "--clean", "--platform", "ios"], {
    cwd: MOBILE_ROOT,
    env: { ...env, EXPO_NO_GIT_STATUS: "1" },
  });

  // The app and its extensions must share a build number; prebuild writes some as literals.
  for (const target of NodeFS.readdirSync(ios)) {
    const plist = NodePath.join(ios, target, "Info.plist");
    if (!NodeFS.existsSync(plist)) continue;
    const current = NodeChildProcess.spawnSync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleVersion", plist],
      { encoding: "utf8" },
    );
    if (current.status === 0 && !current.stdout.trim().startsWith("$(")) {
      run("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleVersion ${number}`, plist]);
    }
  }

  const workspace = NodeFS.readdirSync(ios).find((name) => name.endsWith(".xcworkspace"));
  if (!workspace) {
    throw new Error("prebuild made no Xcode workspace. Check the CocoaPods log", {
      cause: MISSING_WORKSPACE,
    });
  }
  const scheme = workspace.replace(/\.xcworkspace$/, "");
  const archive = NodePath.join(
    NodeOS.homedir(),
    "Library/Developer/Xcode/Archives",
    new Date().toISOString().slice(0, 10),
    `${scheme}-${number}.xcarchive`,
  );
  run(
    "xcodebuild",
    [
      "-workspace",
      NodePath.join(ios, workspace),
      "-scheme",
      scheme,
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=iOS",
      "-archivePath",
      archive,
      // Xcode's default DerivedData sits outside the checkout and is reused by the next release.
      "-allowProvisioningUpdates",
      `CURRENT_PROJECT_VERSION=${number}`,
      "archive",
    ],
    { cwd: MOBILE_ROOT, env },
  );

  // Refuse to ship a build that this commit's updates could not reach.
  const app = NodePath.join(archive, "Products/Applications", `${scheme}.app`);
  const built = NodeFS.readFileSync(
    NodePath.join(app, "EXUpdates.bundle/fingerprint"),
    "utf8",
  ).trim();
  if (built !== hash) {
    throw new Error(`The archive's fingerprint ${built} differs from ${hash}; not uploading.`);
  }

  const exportOptions = NodePath.join(scratch, "ExportOptions.plist");
  NodeFS.writeFileSync(exportOptions, JSON.stringify(upload.options));
  run("plutil", ["-convert", "xml1", exportOptions]);
  run(
    "xcodebuild",
    [
      "-exportArchive",
      "-archivePath",
      archive,
      "-exportOptionsPlist",
      exportOptions,
      "-exportPath",
      NodePath.join(scratch, "export"),
      "-allowProvisioningUpdates",
    ],
    { privateArgs: upload.authentication },
  );

  const tag = `${BUILD_TAG_PREFIX}/${hash}/${number}`;
  const commit = run("git", ["rev-parse", "HEAD"], { capture: true }).trim();
  run("git", ["tag", "--annotate", tag, "--message", `TestFlight build ${number} from ${commit}`]);
  run("git", ["push", "origin", `refs/tags/${tag}`]);
  NodeProcess.stdout.write(
    `Uploaded TestFlight build ${number} (fingerprint ${hash}) and pushed ${tag}.\n`,
  );
  return { hash, number, archive };
}

/**
 * T3 Fork for the iOS Simulator in Release, its JavaScript bundle inside (no Metro), zipped into
 * `output`. Unlike a store build it takes no over-the-air update, so it runs the code it was built
 * from, and pairing links connect on their own (devAutoConnect.ts) so tests can pair by URL.
 */
function simulator(env: NodeJS.ProcessEnv, output: string): void {
  const buildEnv: NodeJS.ProcessEnv = {
    ...env,
    T3CODE_MOBILE_UPDATES_ENABLED: "0",
    EXPO_PUBLIC_T3_BEHAVIOR_PROBE: "1",
    EXPO_NO_GIT_STATUS: "1",
  };
  const ios = NodePath.join(MOBILE_ROOT, "ios");
  timed("prebuild and pod install", () =>
    run("npx", ["expo", "prebuild", "--clean", "--platform", "ios"], {
      cwd: MOBILE_ROOT,
      env: buildEnv,
    }),
  );
  const workspace = NodeFS.readdirSync(ios).find((name) => name.endsWith(".xcworkspace"));
  if (!workspace) throw new Error("prebuild made no Xcode workspace.");
  const scheme = workspace.replace(/\.xcworkspace$/, "");
  const derivedData = NodePath.join(output, "DerivedData");
  timed("xcodebuild", () =>
    run(
      "xcodebuild",
      [
        "-workspace",
        NodePath.join(ios, workspace),
        "-scheme",
        scheme,
        "-configuration",
        "Release",
        "-destination",
        "generic/platform=iOS Simulator",
        "-derivedDataPath",
        derivedData,
        // agent-sim runs Apple's arm64 simulator runtime on x86 Linux, translated; an x86_64
        // slice would not start there. Every Apple silicon Mac runs arm64 simulators too.
        "ARCHS=arm64",
        "ONLY_ACTIVE_ARCH=NO",
        "build",
      ],
      { cwd: MOBILE_ROOT, env: buildEnv },
    ),
  );
  const app = NodePath.join(derivedData, "Build/Products/Release-iphonesimulator", `${scheme}.app`);
  if (!NodeFS.existsSync(NodePath.join(app, "main.jsbundle"))) {
    throw new Error(`${app} has no main.jsbundle; it would need Metro.`);
  }
  const commit = run("git", ["rev-parse", "--short=12", "HEAD"], { capture: true }).trim();
  const zip = NodePath.join(output, `${scheme}-simulator-${commit}.zip`);
  // ditto keeps the executable bits and symlinks that a plain artifact upload drops.
  run("ditto", ["-c", "-k", "--norsrc", "--noextattr", "--keepParent", app, zip]);
  NodeProcess.stdout.write(`${zip}\n`);
}

function timed(label: string, work: () => unknown): void {
  const started = Date.now();
  work();
  NodeProcess.stdout.write(`${label} took ${Math.round((Date.now() - started) / 1000)} s\n`);
}

// `phone` keeps one iPhone on main's newest native build: it ships a TestFlight build when main's
// fingerprint has none, then installs it over Wi-Fi once the phone is locked and holds an older
// build, re-signed for development from the same archive so main's over-the-air updates reach it.

const PHONE_STATE_DIR = NodePath.join(NodeOS.homedir(), "Library/Caches/t3-fork-phone");
const PHONE_STATE_FILE = NodePath.join(PHONE_STATE_DIR, "state.json");
const PHONE_APPS_DIR = NodePath.join(PHONE_STATE_DIR, "builds");
const RELEASE_LOCK_DIR = NodePath.join(PHONE_STATE_DIR, "release.lock");
const XCODE_ARCHIVES_DIR = NodePath.join(NodeOS.homedir(), "Library/Developer/Xcode/Archives");
const T3_HOME = NodePath.join(NodeOS.homedir(), ".t3");
const BUILD_RETRY_MS = 60 * 60 * 1000;
const BUILD_ATTEMPTS = 3;

interface BuildFailures {
  readonly commit: string;
  readonly count: number;
  readonly lastAt: string;
  readonly missingWorkspace?: boolean;
}

interface PhoneState {
  /** The release checkout's commit and its fingerprint, so an unchanged main skips the install. */
  readonly commit?: string;
  readonly fingerprint?: string;
  readonly buildFailures?: BuildFailures;
  /** Problems already reported, so each one notifies once. */
  readonly reported?: ReadonlyArray<string>;
  /** What the last run found on the phone, so the log records only changes. */
  readonly lastSeen?: string;
}

/** Only a missing workspace can retry past the cap. Xcode has not started an upload yet. */
export function shouldBuild(
  failures: BuildFailures | undefined,
  commit: string,
  nowMs: number,
): boolean {
  if (failures === undefined || failures.commit !== commit) return true;
  const elapsed = nowMs - Date.parse(failures.lastAt);
  if (failures.count < BUILD_ATTEMPTS) return elapsed >= BUILD_RETRY_MS;
  return failures.missingWorkspace === true && elapsed >= 24 * BUILD_RETRY_MS;
}

/**
 * What to do about the phone. `installed` is its build number ("" without the app), or null when
 * the Mac can't reach it. Only an older build is replaced: the same build from TestFlight, a newer
 * test build from a branch, and an app the user deleted are left alone.
 */
export function nextPhoneAction(
  installed: string | null,
  target: string,
  isLocked: () => boolean,
): "unreachable" | "absent" | "current" | "wait-for-lock" | "install" {
  if (installed === null) return "unreachable";
  if (installed === "") return "absent";
  if (!(Number(installed) < Number(target))) return "current";
  return isLocked() ? "install" : "wait-for-lock";
}

function phone(): void {
  if (!NodeProcess.env.FORK_PHONE_DEVICE) {
    throw new Error(
      "Set FORK_PHONE_DEVICE to the phone's UDID from `xcrun devicectl list devices`.",
    );
  }
  let status = 0;
  withReleaseLock("skip", () => {
    try {
      followMain();
    } catch (error) {
      reportOnce(
        `checkout:${errorMessage(error)}`,
        "T3 Fork phone build is stuck",
        errorMessage(error),
      );
      throw error;
    }
    // Main's copy of this script runs the rest, so a change to it applies on the run that pulls it.
    const step = NodeChildProcess.spawnSync(
      NodeProcess.execPath,
      [NodeURL.fileURLToPath(import.meta.url), "phone-step"],
      { stdio: "inherit" },
    );
    status = step.status ?? 1;
  });
  if (status !== 0) NodeProcess.exit(status);
}

/** Moves the release checkout to origin/main, unless it has changes of its own. */
function followMain(): void {
  run("git", ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
  const head = run("git", ["rev-parse", "HEAD"], { capture: true }).trim();
  const main = run("git", ["rev-parse", "origin/main"], { capture: true }).trim();
  if (head === main) return;
  requireCleanCheckout();
  run("git", ["checkout", "--quiet", "--detach", "origin/main"]);
}

// Upload tags precede Apple's processing. Only the release Mac can read internal testing
// status. Publish just the build, minimum OS and expiry, never tester or account data.
export function testFlightStatus(target: string, response: string): string {
  const [status, ...body] = response.split("\n");
  if (status !== "200") throw new Error("App Store Connect lookup failed.");
  const { data, included } = JSON.parse(body.join("\n"));
  if (!Array.isArray(data)) throw new Error("Missing App Store Connect builds.");
  const build = data[0];
  const attributes = build?.attributes;
  const detail = included?.find(
    (item: { type: string; id: string }) =>
      item.type === "buildBetaDetails" &&
      item.id === build?.relationships?.buildBetaDetail?.data?.id,
  );
  const expiry = Date.parse(attributes?.expirationDate);
  if (
    attributes?.version !== target ||
    attributes.processingState !== "VALID" ||
    attributes.expired !== false ||
    detail?.attributes?.internalBuildState !== "IN_BETA_TESTING" ||
    !/^\d+(?:\.\d+)*$/.test(attributes.minOsVersion) ||
    !Number.isFinite(expiry)
  )
    return "unavailable";
  return `${target}/${attributes.minOsVersion}/${expiry}`;
}

function publishTestFlightStatus(target: string): void {
  const helper =
    NodeProcess.env.FORK_ASC_CLI ??
    NodePath.join(NodeOS.homedir(), "Developer/finch-release/asc.mjs");
  const path =
    `/v1/builds?filter[app]=6833945008&filter[version]=${target}&limit=1` +
    "&fields[builds]=version,minOsVersion,expirationDate,processingState,expired,buildBetaDetail" +
    "&include=buildBetaDetail&fields[buildBetaDetails]=internalBuildState";
  const response = NodeChildProcess.execFileSync(NodeProcess.execPath, [helper, "GET", path], {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const status = testFlightStatus(target, response);
  const prefix = `refs/tags/${STATUS_TAG_PREFIX}/`;
  const last = run("git", ["ls-remote", "--tags", "origin", `${prefix}*`], { capture: true })
    .trim()
    .split("\n")
    .map((line) => line.split(prefix)[1] ?? "")
    .sort()
    .at(-1);
  // Preserve first availability across five-minute polls. A withdrawal supersedes the earlier
  // marker even when the app was offline for the entire release.
  if (last?.endsWith(`/${status}`)) return;
  run("git", ["push", "origin", `HEAD:${prefix}${Date.now()}/${status}`]);
}

function deliverToPhone(env: NodeJS.ProcessEnv, device: string): void {
  const commit = run("git", ["rev-parse", "HEAD"], { capture: true }).trim();
  const known = readPhoneState();
  let hash = known.commit === commit ? known.fingerprint : undefined;
  if (hash === undefined) {
    run("vp", ["i", "--frozen-lockfile", "--", "--yes"]);
    hash = fingerprint(env);
    writePhoneState({ ...readPhoneState(), commit, fingerprint: hash });
  }

  let target = newestBuild(buildsWithFingerprint(hash));
  if (target === undefined) {
    const state = readPhoneState();
    if (!shouldBuild(state.buildFailures, commit, Date.now())) return;
    log(`main ${commit.slice(0, 9)} changed native code; building it for TestFlight`);
    try {
      requireCleanCheckout();
      target = shipToTestFlight(env).number;
    } catch (error) {
      const count = state.buildFailures?.commit === commit ? state.buildFailures.count + 1 : 1;
      const missingWorkspace = error instanceof Error && error.cause === MISSING_WORKSPACE;
      writePhoneState({
        ...readPhoneState(),
        buildFailures: { commit, count, lastAt: new Date().toISOString(), missingWorkspace },
      });
      const retry = missingWorkspace
        ? "It retries hourly for three attempts, then daily."
        : "It stops after three attempts.";
      reportOnce(
        `build:${commit}`,
        "T3 Fork phone build failed",
        `Main at ${commit.slice(0, 9)} changed native code, and building it failed: ${errorMessage(error)}. ${retry}`,
      );
      throw error;
    }
  }

  try {
    publishTestFlightStatus(target);
  } catch {
    // An Apple API or GitHub outage must never block a local install.
    log("Could not update TestFlight availability. Retrying on the next phone check.");
  }

  const bundleId = env.T3CODE_IOS_BUNDLE_ID ?? "";
  const app = installedApp(device, bundleId);
  noteWhatPhoneHas(app, target);
  const action = nextPhoneAction(app?.build ?? null, target, () => phoneLocked(device));
  if (action !== "install") return;
  log(`installing build ${target} on ${device}`);
  try {
    const app = developmentApp(target, env.T3CODE_IOS_TEAM_ID ?? "");
    run("xcrun", ["devicectl", "device", "install", "app", "--device", device, "--quiet", app]);
    const installed = installedApp(device, bundleId);
    noteWhatPhoneHas(installed, target);
    if (installed?.build !== target) {
      throw new Error(
        `the phone reports build ${installed?.build || "none"} after installing ${target}`,
      );
    }
  } catch (error) {
    reportOnce(
      `install:${target}`,
      "T3 Fork didn't install on your phone",
      `Build ${target}: ${errorMessage(error)}. It tries again the next time the phone is locked.`,
    );
    throw error;
  }
  const subject = run("git", ["log", "-1", "--pretty=%s"], { capture: true }).trim();
  log(`installed build ${target}`);
  notify("T3 Fork updated", `Build ${target} is on your phone. Main is at: ${subject}`);
}

function newestBuild(builds: ReadonlyArray<string>): string | undefined {
  return builds.reduce<string | undefined>(
    (newest, build) => (newest === undefined || Number(build) > Number(newest) ? build : newest),
    undefined,
  );
}

/** devicectl's JSON result, or null when it fails, as it does while the phone is out of reach. */
function devicectl(args: ReadonlyArray<string>): unknown {
  const result = NodeChildProcess.spawnSync(
    "xcrun",
    ["devicectl", ...args, "--timeout", "30", "--quiet", "--json-output", "-"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.status !== 0) return null;
  try {
    return (JSON.parse(result.stdout) as { result?: unknown }).result ?? null;
  } catch {
    return null;
  }
}

interface InstalledApp {
  /** Its build number, or "" when the phone doesn't have the app. */
  readonly build: string;
  /** Signed by a developer, as this Mac's installs are, rather than by Apple for TestFlight. */
  readonly developerSigned: boolean;
}

/** The app on the phone, or null when the Mac can't reach it. */
function installedApp(device: string, bundleId: string): InstalledApp | null {
  // Without --include-all-apps devicectl lists only developer-signed apps, so a TestFlight copy
  // would look like no app at all.
  const result = devicectl([
    "device",
    "info",
    "apps",
    "--device",
    device,
    "--bundle-id",
    bundleId,
    "--include-all-apps",
  ]);
  if (result === null) return null;
  const apps =
    (
      result as {
        apps?: ReadonlyArray<{
          bundleIdentifier?: string;
          bundleVersion?: string;
          builtByDeveloper?: boolean;
        }>;
      }
    ).apps ?? [];
  const app = apps.find((candidate) => candidate.bundleIdentifier === bundleId);
  return { build: app?.bundleVersion ?? "", developerSigned: app?.builtByDeveloper === true };
}

function noteWhatPhoneHas(app: InstalledApp | null, target: string): void {
  const seen =
    app === null
      ? "the phone is out of reach"
      : app.build === ""
        ? "the phone has no T3 Fork"
        : `the phone has build ${app.build} ${app.developerSigned ? "from this Mac" : "from TestFlight"}`;
  const { buildFailures, ...state } = readPhoneState();
  if (!buildFailures && state.lastSeen === seen) return;
  writePhoneState({ ...state, lastSeen: seen });
  log(`${seen}; main's newest build is ${target}`);
}

function phoneLocked(device: string): boolean {
  const result = devicectl(["device", "info", "lockState", "--device", device]);
  return (result as { passcodeRequired?: boolean } | null)?.passcodeRequired === true;
}

/** The build's archive re-signed for development and unpacked for devicectl, made once per build. */
function developmentApp(number: string, teamId: string): string {
  const dir = NodePath.join(PHONE_APPS_DIR, number);
  const made = unpackedApp(dir);
  if (made !== undefined) return made;
  const archive = findArchive(number);
  if (archive === undefined) {
    throw new Error(`this Mac has no archive of build ${number} in ${XCODE_ARCHIVES_DIR}`);
  }
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-phone-"));
  try {
    const exportOptions = NodePath.join(scratch, "ExportOptions.plist");
    NodeFS.writeFileSync(
      exportOptions,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>debugging</string>
  <key>teamID</key><string>${teamId}</string>
  <key>signingStyle</key><string>automatic</string>
</dict>
</plist>
`,
    );
    const exported = NodePath.join(scratch, "export");
    run("xcodebuild", [
      "-exportArchive",
      "-archivePath",
      archive,
      "-exportOptionsPlist",
      exportOptions,
      "-exportPath",
      exported,
      "-allowProvisioningUpdates",
    ]);
    const ipa = NodeFS.readdirSync(exported).find((name) => name.endsWith(".ipa"));
    if (ipa === undefined) throw new Error("the development export made no .ipa");
    // Each copy is a few hundred MB, and only main's newest build is ever installed.
    NodeFS.rmSync(PHONE_APPS_DIR, { recursive: true, force: true });
    NodeFS.mkdirSync(dir, { recursive: true });
    run("ditto", ["-x", "-k", NodePath.join(exported, ipa), dir]);
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
  const app = unpackedApp(dir);
  if (app === undefined) throw new Error(`the export of build ${number} holds no app`);
  return app;
}

function unpackedApp(dir: string): string | undefined {
  const payload = NodePath.join(dir, "Payload");
  if (!NodeFS.existsSync(payload)) return undefined;
  const app = NodeFS.readdirSync(payload).find((name) => name.endsWith(".app"));
  return app === undefined ? undefined : NodePath.join(payload, app);
}

function findArchive(number: string): string | undefined {
  if (!NodeFS.existsSync(XCODE_ARCHIVES_DIR)) return undefined;
  for (const day of NodeFS.readdirSync(XCODE_ARCHIVES_DIR)) {
    const dayDir = NodePath.join(XCODE_ARCHIVES_DIR, day);
    if (!NodeFS.statSync(dayDir).isDirectory()) continue;
    const archive = NodeFS.readdirSync(dayDir).find((name) =>
      name.endsWith(`-${number}.xcarchive`),
    );
    if (archive !== undefined) return NodePath.join(dayDir, archive);
  }
  return undefined;
}

/**
 * One release at a time per Mac: `phone` and `testflight` share the release checkout. A busy lock
 * makes `phone` wait for its next run and `testflight` fail.
 */
function withReleaseLock(whenBusy: "skip" | "fail", work: () => void): void {
  NodeFS.mkdirSync(PHONE_STATE_DIR, { recursive: true });
  const pidFile = NodePath.join(RELEASE_LOCK_DIR, "pid");
  try {
    NodeFS.mkdirSync(RELEASE_LOCK_DIR);
  } catch {
    const holder = Number(NodeFS.existsSync(pidFile) ? NodeFS.readFileSync(pidFile, "utf8") : 0);
    // A lock without a pid yet was taken a moment ago.
    const justTaken =
      holder === 0 && Date.now() - NodeFS.statSync(RELEASE_LOCK_DIR).mtimeMs < 60_000;
    if (justTaken || (holder > 0 && processAlive(holder))) {
      if (whenBusy === "skip") return;
      throw new Error(`Another release is running (lock ${RELEASE_LOCK_DIR}).`);
    }
    NodeFS.rmSync(RELEASE_LOCK_DIR, { recursive: true, force: true });
    NodeFS.mkdirSync(RELEASE_LOCK_DIR);
  }
  NodeFS.writeFileSync(pidFile, String(NodeProcess.pid));
  try {
    work();
  } finally {
    NodeFS.rmSync(RELEASE_LOCK_DIR, { recursive: true, force: true });
  }
}

function processAlive(pid: number): boolean {
  try {
    NodeProcess.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPhoneState(): PhoneState {
  try {
    return JSON.parse(NodeFS.readFileSync(PHONE_STATE_FILE, "utf8")) as PhoneState;
  } catch {
    return {};
  }
}

function writePhoneState(state: PhoneState): void {
  NodeFS.mkdirSync(PHONE_STATE_DIR, { recursive: true });
  NodeFS.writeFileSync(PHONE_STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function reportOnce(key: string, title: string, body: string): void {
  const state = readPhoneState();
  if (state.reported?.includes(key)) return;
  writePhoneState({ ...state, reported: [...(state.reported ?? []), key].slice(-50) });
  notify(title, body);
}

/** A Mac notification, plus a push to every phone registered for direct push from this Mac. */
function notify(title: string, body: string): void {
  NodeChildProcess.spawnSync(
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      title,
      body,
    ],
    { stdio: "ignore" },
  );
  NodeChildProcess.spawnSync(
    NodeProcess.execPath,
    [
      NodePath.join(REPO_ROOT, "apps/server/src/bin.ts"),
      "push",
      "send",
      "--base-dir",
      T3_HOME,
      "--title",
      title,
      "--body",
      body,
    ],
    { stdio: "ignore" },
  );
}

function log(message: string): void {
  NodeProcess.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
  const command = NodeProcess.argv[2];
  const env = loadReleaseEnvironment();
  if (command === "fingerprint") NodeProcess.stdout.write(`${fingerprint(env)}\n`);
  else if (command === "update") update(env);
  else if (command === "testflight") testflight(env);
  else if (command === "phone") phone();
  else if (command === "phone-step") deliverToPhone(env, NodeProcess.env.FORK_PHONE_DEVICE ?? "");
  else if (command === "simulator" && NodeProcess.argv[3]) {
    simulator(env, NodePath.resolve(NodeProcess.argv[3]));
  } else {
    NodeProcess.stderr.write(
      "Usage: node scripts/mobile-fork-release.ts <testflight|phone|update|fingerprint|simulator <output dir>>\n",
    );
    NodeProcess.exit(1);
  }
}
