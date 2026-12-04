// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Tests host-side install helpers that use Node fs directly.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  createRestorePoint,
  listRestorePoints,
  pruneRestorePoints,
  restoreFromPoint,
  returnAppFromPoint,
  type RestoreTargets,
} from "./fork-install-backup.ts";

const at = (iso: string) => new Date(iso);
// macOS takes the `cp -c` clone path, other hosts the portable copy; both must round-trip.
const HOST_PLATFORM = HostProcess.Platform.defaultValue();

function makeHome() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-restore-"));
  const targets: RestoreTargets = {
    userdata: NodePath.join(root, ".t3/userdata"),
    tools: NodePath.join(root, ".t3/tools"),
    electronProfile: NodePath.join(root, "Library/Application Support/t3code-v2"),
  };
  const appPath = NodePath.join(root, "Applications/T3 Code (Fork).app");
  const write = (path: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, text);
  };
  write(NodePath.join(targets.userdata, "statev2.sqlite"), "db v1");
  write(NodePath.join(targets.userdata, "statev2.sqlite-wal"), "wal v1");
  write(NodePath.join(targets.userdata, "secrets/relay"), "secret");
  write(NodePath.join(targets.tools, "antigravity-acp/agy"), "agy 1.5.12");
  write(NodePath.join(targets.electronProfile, "Local State"), "profile v1");
  write(NodePath.join(appPath, "Contents/Info.plist"), "app 0.1.10");
  NodeFS.symlinkSync("statev2.sqlite", NodePath.join(targets.userdata, "db-link"));
  return {
    root,
    targets,
    appPath,
    backupsDir: NodePath.join(root, ".t3/backups"),
    write,
    read: (path: string) => NodeFS.readFileSync(path, "utf8"),
  };
}

describe("fork install restore points", () => {
  it("saves the data and moves the old app aside, then a rollback brings both back", () => {
    const home = makeHome();
    const point = createRestorePoint({
      backupsDir: home.backupsDir,
      targets: home.targets,
      appPath: home.appPath,
      appVersion: "0.1.10-fork.20261201.cb2fc3dd2174",
      now: at("2026-12-02T10:00:00.000Z"),
      platform: HOST_PLATFORM,
    });
    assert.isFalse(NodeFS.existsSync(home.appPath), "the old app moves into the restore point");

    // The new build installs, migrates the database and rewrites a runtime and the profile.
    home.write(NodePath.join(home.appPath, "Contents/Info.plist"), "app 0.1.12");
    home.write(NodePath.join(home.targets.userdata, "statev2.sqlite"), "db v2 migrated");
    home.write(NodePath.join(home.targets.userdata, "workflows.json"), "new upstream file");
    home.write(NodePath.join(home.targets.tools, "antigravity-acp/agy"), "agy 1.6.0");
    home.write(NodePath.join(home.targets.electronProfile, "Local State"), "profile v2");

    const { asidePath } = restoreFromPoint({
      point,
      backupsDir: home.backupsDir,
      targets: home.targets,
      appPath: home.appPath,
      now: at("2026-12-02T11:00:00.000Z"),
      platform: HOST_PLATFORM,
    });

    assert.strictEqual(home.read(NodePath.join(home.appPath, "Contents/Info.plist")), "app 0.1.10");
    assert.strictEqual(home.read(NodePath.join(home.targets.userdata, "statev2.sqlite")), "db v1");
    assert.strictEqual(
      home.read(NodePath.join(home.targets.userdata, "statev2.sqlite-wal")),
      "wal v1",
    );
    assert.strictEqual(home.read(NodePath.join(home.targets.userdata, "secrets/relay")), "secret");
    assert.isFalse(NodeFS.existsSync(NodePath.join(home.targets.userdata, "workflows.json")));
    assert.strictEqual(
      NodeFS.readlinkSync(NodePath.join(home.targets.userdata, "db-link")),
      "statev2.sqlite",
    );
    assert.strictEqual(
      home.read(NodePath.join(home.targets.tools, "antigravity-acp/agy")),
      "agy 1.5.12",
    );
    assert.strictEqual(
      home.read(NodePath.join(home.targets.electronProfile, "Local State")),
      "profile v1",
    );

    // The rollback can itself be undone: the newer app and data sit aside, untouched.
    assert.strictEqual(
      home.read(NodePath.join(asidePath, "userdata/statev2.sqlite")),
      "db v2 migrated",
    );
    assert.strictEqual(
      home.read(NodePath.join(asidePath, "app/Contents/Info.plist")),
      "app 0.1.12",
    );
    // And the restore point is still whole, so it can be used again.
    assert.strictEqual(home.read(NodePath.join(point.path, "userdata/statev2.sqlite")), "db v1");
    assert.strictEqual(
      home.read(NodePath.join(point.path, "app/Contents/Info.plist")),
      "app 0.1.10",
    );
  });

  it("skips a running server's socket instead of failing the install", async () => {
    const home = makeHome();
    const socketPath = NodePath.join(home.targets.userdata, "s.sock");
    const server = NodeNet.createServer();
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const point = createRestorePoint({
        backupsDir: home.backupsDir,
        targets: home.targets,
        appPath: home.appPath,
        appVersion: null,
        now: at("2026-12-02T10:00:00.000Z"),
        platform: HOST_PLATFORM,
      });
      assert.isFalse(NodeFS.existsSync(NodePath.join(point.path, "userdata/s.sock")));
      assert.strictEqual(home.read(NodePath.join(point.path, "userdata/statev2.sqlite")), "db v1");
    } finally {
      server.close();
    }
  });

  it("a point saved by an install that crashed before moving the app leaves the live app alone", () => {
    const home = makeHome();
    const point = createRestorePoint({
      backupsDir: home.backupsDir,
      targets: home.targets,
      appPath: home.appPath,
      appVersion: "v1",
      now: at("2026-12-02T10:00:00.000Z"),
      platform: HOST_PLATFORM,
    });
    // The manifest says the app was saved, but the move never happened.
    NodeFS.renameSync(NodePath.join(point.path, "app"), home.appPath);
    home.write(NodePath.join(home.targets.userdata, "statev2.sqlite"), "db v2 migrated");

    restoreFromPoint({
      point,
      backupsDir: home.backupsDir,
      targets: home.targets,
      appPath: home.appPath,
      now: at("2026-12-02T11:00:00.000Z"),
      platform: HOST_PLATFORM,
    });

    assert.strictEqual(home.read(NodePath.join(home.appPath, "Contents/Info.plist")), "app 0.1.10");
    assert.strictEqual(home.read(NodePath.join(home.targets.userdata, "statev2.sqlite")), "db v1");
  });

  it("keeps only the newest restore points and ignores half-written ones", () => {
    const home = makeHome();
    for (const hour of ["08", "09", "10"]) {
      home.write(NodePath.join(home.appPath, "Contents/Info.plist"), `app ${hour}`);
      createRestorePoint({
        backupsDir: home.backupsDir,
        targets: home.targets,
        appPath: home.appPath,
        appVersion: `v${hour}`,
        now: at(`2026-12-02T${hour}:00:00.000Z`),
        platform: HOST_PLATFORM,
      });
    }
    // A copy interrupted before its manifest was written is not a restore point.
    NodeFS.mkdirSync(NodePath.join(home.backupsDir, "fork-install-2026-12-02T11-00-00-000Z"));

    const removed = pruneRestorePoints(home.backupsDir, 2);

    assert.deepStrictEqual(
      removed.map((path) => NodePath.basename(path)),
      ["fork-install-2026-12-02T08-00-00-000Z"],
    );
    assert.deepStrictEqual(
      listRestorePoints(home.backupsDir).map((point) => point.appVersion),
      ["v10", "v09"],
    );
  });

  it("deletes an old restore point that holds an agent runtime's read-only version folder", () => {
    const home = makeHome();
    addReadOnlyRuntime(home);
    const save = (hour: string) => {
      home.write(NodePath.join(home.appPath, "Contents/Info.plist"), `app ${hour}`);
      return createRestorePoint({
        backupsDir: home.backupsDir,
        targets: home.targets,
        appPath: home.appPath,
        appVersion: `v${hour}`,
        now: at(`2026-12-02T${hour}:00:00.000Z`),
        platform: HOST_PLATFORM,
      });
    };
    const older = save("08");
    save("09");

    pruneRestorePoints(home.backupsDir, 1);

    assert.isFalse(NodeFS.existsSync(older.path));
    assert.deepStrictEqual(
      listRestorePoints(home.backupsDir).map((point) => point.appVersion),
      ["v09"],
    );
  });

  it("an install that fails before the new app is in place puts the old app back", () => {
    const home = makeHome();
    addReadOnlyRuntime(home);
    const point = createRestorePoint({
      backupsDir: home.backupsDir,
      targets: home.targets,
      appPath: home.appPath,
      appVersion: "0.1.10-fork.20261201.cb2fc3dd2174",
      now: at("2026-12-02T10:00:00.000Z"),
      platform: HOST_PLATFORM,
    });
    // The copy of the new app died halfway.
    home.write(NodePath.join(home.appPath, "Contents/Info.plist"), "app 0.1.11, half copied");

    returnAppFromPoint({ point, appPath: home.appPath, platform: HOST_PLATFORM });

    assert.strictEqual(home.read(NodePath.join(home.appPath, "Contents/Info.plist")), "app 0.1.10");
    assert.strictEqual(home.read(NodePath.join(home.targets.userdata, "statev2.sqlite")), "db v1");
    assert.deepStrictEqual(listRestorePoints(home.backupsDir), []);
    assert.isFalse(NodeFS.existsSync(point.path));
  });
});

/** Agent runtimes install each version into a folder they then make read-only. */
function addReadOnlyRuntime(home: ReturnType<typeof makeHome>) {
  const version = NodePath.join(home.targets.tools, "antigravity-acp/darwin-arm64/versions/f0d9");
  home.write(NodePath.join(version, "antigravity"), "agy binary");
  NodeFS.chmodSync(NodePath.join(version, "antigravity"), 0o500);
  NodeFS.chmodSync(version, 0o500);
}
