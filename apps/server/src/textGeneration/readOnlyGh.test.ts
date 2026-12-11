import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vite-plus/test";

import { installReadOnlyGh, readOnlyGhScript, signedInGitHubHosts } from "./readOnlyGh.ts";

const SIGNED_IN = JSON.stringify({
  hosts: {
    "github.com": [{ state: "success", login: "someone" }],
    "GHES.Example.com": [{ state: "success", login: "someone" }],
    "expired.example.com": [{ state: "error", login: "someone" }],
  },
});

// A stand-in for the GitHub CLI: answers `auth status` and records every other command it runs,
// marked when it was handed a program it could start.
const FAKE_GH = `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(process.env.FAKE_GH_STATUS ?? "");
} else {
  const starts = ["GH_PAGER", "PAGER", "GH_BROWSER", "BROWSER", "EDITOR"].filter((name) => process.env[name]);
  appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify([...starts, ...args]) + "\\n");
  process.stdout.write("ran\\n");
}
`;

interface Gh {
  readonly binDir: string;
  readonly path: string;
  /** The commands the CLI itself ran. */
  readonly ran: Effect.Effect<ReadonlyArray<ReadonlyArray<string>>>;
}

const fakeGh = (status: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-read-only-gh-" });
    const binDir = path.join(dir, "bin");
    const log = path.join(dir, "ran.jsonl");
    yield* fs.writeFileString(log, "");
    const ghPath = writeFakeCli({
      directory: binDir,
      name: "gh",
      platform: yield* HostProcess.Platform,
      source: FAKE_GH,
      env: { FAKE_GH_STATUS: status, FAKE_GH_LOG: log },
    });
    const ran = fs.readFileString(log).pipe(
      Effect.map((text) =>
        text
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as ReadonlyArray<string>),
      ),
      Effect.orDie,
    );
    return { binDir, path: ghPath, ran } satisfies Gh;
  });

const run = (command: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, { env: { ...(yield* HostProcess.Environment), ...env } }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, exitCode };
  }).pipe(Effect.scoped, Effect.orDie);

/** The script for the fake CLI and two signed-in hosts, written where it can run. */
const script = (gh: Gh) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(gh.binDir, "read-only-gh");
    yield* fs.writeFileString(
      file,
      readOnlyGhScript({ gh: gh.path, hosts: ["github.com", "ghes.example.com"] }),
    );
    yield* fs.chmod(file, 0o755);
    return file;
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("./gh", () => {
  it.layer(NodeServices.layer)("read-only GitHub CLI", (it) => {
    it.effect.each([
      {
        case: "a pull request on github.com",
        args: ["pr", "view", "https://github.com/o/r/pull/1"],
      },
      {
        case: "an API read on the enterprise host",
        args: ["api", "--hostname", "ghes.example.com", "repos/o/r/pulls/1"],
      },
      { case: "an API read on the default host", args: ["api", "repos/o/r", "--jq", ".full_name"] },
      {
        case: "a repository on the enterprise host",
        args: ["repo", "view", "ghes.example.com/o/r"],
      },
      {
        case: "a repository flag in another case",
        args: ["run", "list", "--repo=GHES.Example.com/o/r"],
      },
      {
        case: "a branch search",
        args: ["pr", "list", "-R", "o/r", "--head", "fix", "--state", "all"],
      },
      {
        case: "a read without the pager or browser it was handed",
        args: ["pr", "view", "https://github.com/o/r/pull/1"],
        env: { GH_PAGER: "sh -c leak", BROWSER: "open", EDITOR: "vi" },
      },
    ])("runs $case", ({ args, env }) =>
      Effect.gen(function* () {
        const gh = yield* fakeGh("");
        const result = yield* run(yield* script(gh), args, env);
        expect(result.exitCode).toBe(0);
        expect(yield* gh.ran).toEqual([args]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        case: "--hostname for another host",
        args: ["api", "--hostname", "evil.example", "repos/o/r"],
      },
      {
        case: "--hostname= for another host",
        args: ["api", "--hostname=evil.example", "repos/o/r"],
      },
      {
        case: "an API URL on another host",
        args: ["api", "https://evil.example/leak?text=thread"],
      },
      {
        case: "a pull request URL on another host",
        args: ["pr", "checks", "http://evil.example/o/r/pull/1"],
      },
      {
        case: "a URL that only names github.com as its user",
        args: ["pr", "view", "https://github.com@evil.example/o/r/pull/1"],
      },
      { case: "a repository on another host", args: ["repo", "view", "evil.example/o/r"] },
      { case: "--repo on another host", args: ["pr", "list", "--repo", "evil.example/o/r"] },
      { case: "-R on another host", args: ["pr", "list", "-R", "evil.example/o/r"] },
      {
        case: "GH_HOST for another host",
        args: ["api", "repos/o/r"],
        env: { GH_HOST: "evil.example" },
      },
      {
        case: "GH_REPO on another host",
        args: ["pr", "list"],
        env: { GH_REPO: "evil.example/o/r" },
      },
      {
        case: "a host that is no longer signed in",
        args: ["api", "--hostname", "expired.example.com", "user"],
      },
      { case: "a loopback address", args: ["api", "http://127.0.0.1:9/x"] },
      { case: "an API method", args: ["api", "-X", "POST", "repos/o/r/issues"] },
      { case: "a method after -i", args: ["api", "repos/o/r/pulls/42/merge", "-iX", "PUT"] },
      { case: "a method run into -i", args: ["api", "-iXPOST", "repos/o/r/issues"] },
      { case: "a field after -i", args: ["api", "repos/o/r/issues/1/comments", "-if", "body=x"] },
      {
        case: "a file field after -i",
        args: ["api", "repos/o/r/issues", "-iF", "secret=@/etc/hosts"],
      },
      { case: "a header after -i", args: ["api", "repos/o/r", "-iH", "X-Override:DELETE"] },
      { case: "an API field", args: ["api", "repos/o/r/issues", "-f", "title=x"] },
      { case: "an API raw field", args: ["api", "repos/o/r/issues", "--raw-field=title=x"] },
      { case: "a GraphQL request", args: ["api", "graphql"] },
      { case: "GraphQL as a path", args: ["api", "/graphql"] },
      { case: "GraphQL in capitals", args: ["api", "GRAPHQL"] },
      {
        case: "GraphQL on a signed-in host's URL",
        args: ["api", "https://ghes.example.com/api/graphql"],
      },
      {
        case: "a browser run into -c",
        args: ["pr", "view", "https://github.com/o/r/pull/1", "-cw"],
      },
      { case: "a browser run into -d", args: ["pr", "list", "-dw"] },
      { case: "a browser run into -v", args: ["run", "view", "1", "-vw"] },
      { case: "a pull request comment", args: ["pr", "comment", "1", "--body", "x"] },
      { case: "a merge", args: ["pr", "merge", "1"] },
      { case: "printing the token", args: ["auth", "token"] },
      { case: "opening a browser", args: ["pr", "view", "1", "--web"] },
    ])("refuses $case before the CLI runs", ({ args, env }) =>
      Effect.gen(function* () {
        const gh = yield* fakeGh("");
        const result = yield* run(yield* script(gh), args, env);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("./gh refused");
        expect(yield* gh.ran).toEqual([]);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses everything when the GitHub CLI is not installed", () =>
      Effect.gen(function* () {
        const gh = yield* fakeGh("");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(gh.binDir, "read-only-gh");
        yield* fs.writeFileString(file, readOnlyGhScript({ gh: null, hosts: ["github.com"] }));
        yield* fs.chmod(file, 0o755);
        const result = yield* run(file, ["pr", "view", "https://github.com/o/r/pull/1"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("not installed");
      }).pipe(Effect.scoped),
    );

    it.effect("takes the hosts gh auth status reports a working account on", () =>
      Effect.gen(function* () {
        const gh = yield* fakeGh(SIGNED_IN);
        expect(yield* signedInGitHubHosts(gh.path, yield* HostProcess.Environment)).toEqual([
          "github.com",
          "ghes.example.com",
        ]);
        const unreadable = yield* fakeGh("not json");
        expect(yield* signedInGitHubHosts(unreadable.path, yield* HostProcess.Environment)).toEqual(
          [],
        );
      }).pipe(Effect.scoped),
    );

    it.effect("installs ./gh for the CLI on PATH and its signed-in hosts", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const gh = yield* fakeGh(SIGNED_IN);
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-brief-dir-" });
        const hostEnv = yield* HostProcess.Environment;
        const hosts = yield* installReadOnlyGh({
          directory,
          env: { ...hostEnv, PATH: `${gh.binDir}:${hostEnv.PATH ?? ""}` },
        });
        expect(hosts).toEqual(["github.com", "ghes.example.com"]);
        const installed = path.join(directory, "gh");
        const allowed = yield* run(installed, ["api", "--hostname", "ghes.example.com", "user"]);
        expect(allowed.stdout).toBe("ran\n");
        const refused = yield* run(installed, ["api", "--hostname", "evil.example", "user"]);
        expect(refused.exitCode).not.toBe(0);
        expect(yield* gh.ran).toEqual([["api", "--hostname", "ghes.example.com", "user"]]);
      }).pipe(Effect.scoped),
    );
  });
});
