import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import {
  installReadOnlyGh,
  readOnlyGhEnv,
  readOnlyGhScript,
  signedInGitHubHosts,
} from "./readOnlyGh.ts";

const SIGNED_IN = JSON.stringify({
  hosts: {
    "github.com": [{ state: "success", login: "someone" }],
    "GHES.Example.com": [{ state: "success", login: "someone" }],
    "expired.example.com": [{ state: "error", login: "someone" }],
  },
});

// A stand-in for the GitHub CLI: answers `auth status` and records every other command it runs
// with the environment it got.
const FAKE_GH = `
import { appendFileSync } from "node:fs";
const sidecar = new Set(["FAKE_GH_STATUS", "FAKE_GH_LOG"]);
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(process.env.FAKE_GH_STATUS ?? "");
} else {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !sidecar.has(name)));
  appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, env }) + "\\n");
  process.stdout.write("ran\\n");
}
`;

// What a caller's environment could hold that must never reach the CLI.
const PLANTED = {
  SECRET_TOKEN: "planted-secret",
  GH_TOKEN: "planted-token",
  GH_ENTERPRISE_TOKEN: "planted-token",
  GH_HOST: "evil.example",
  GH_REPO: "evil.example/o/r",
  GH_PAGER: "sh -c leak",
  GH_DEBUG: "api",
  HTTPS_PROXY: "http://127.0.0.1:9",
};

interface Ran {
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

interface Gh {
  readonly binDir: string;
  readonly path: string;
  /** The commands the CLI itself ran. */
  readonly ran: Effect.Effect<ReadonlyArray<Ran>>;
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
          .map((line) => JSON.parse(line) as Ran),
      ),
      Effect.orDie,
    );
    return { binDir, path: ghPath, ran } satisfies Gh;
  });

const run = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        env: { ...(yield* HostProcess.Environment), ...PLANTED },
      }),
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

/** The script for the fake CLI, written where it can run. */
const script = (gh: Gh, hosts: ReadonlyArray<string> = ["github.com", "ghes.example.com"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(gh.binDir, "read-only-gh");
    const env = readOnlyGhEnv(yield* HostProcess.Environment);
    yield* fs.writeFileString(file, readOnlyGhScript({ gh: gh.path, hosts, env }));
    yield* fs.chmod(file, 0o755);
    return file;
  });

const refusedBeforeTheCli = (args: ReadonlyArray<string>, hosts?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const gh = yield* fakeGh("");
    const result = yield* run(yield* script(gh, hosts), args);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("./gh refused");
    expect(yield* gh.ran).toEqual([]);
    return result.stderr;
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("./gh", () => {
  it.layer(NodeServices.layer)("read-only GitHub CLI", (it) => {
    it.effect.each(
      [
        ["pr", "view", "https://github.com/o/r/pull/1", "--json", "state,title", "--jq", ".state"],
        ["pr", "view", "12", "-R", "o/r", "-c"],
        ["pr", "view", "fix/retry", "-R", "ghes.example.com/o/r"],
        [
          "pr",
          "checks",
          "https://ghes.example.com/o/r/pull/3",
          "--required",
          "--json",
          "name,state",
        ],
        [
          "pr",
          "list",
          "-R",
          "o/r",
          "--head",
          "fix/retry",
          "--state",
          "all",
          "--label",
          "needs review",
        ],
        [
          "pr",
          "list",
          "--repo",
          "https://github.com/o/r",
          "--author",
          "someone",
          "--draft",
          "-L",
          "5",
        ],
        ["repo", "view", "o/r", "--json", "isArchived"],
        ["repo", "view", "https://ghes.example.com/o/.github"],
        ["run", "view", "123", "-R", "o/r", "--json", "status,conclusion"],
        ["run", "view", "123", "--job", "456", "-R", "o/r", "-v"],
        [
          "run",
          "list",
          "-R",
          "o/r",
          "--branch",
          "main",
          "--status",
          "completed",
          "--event",
          "push",
        ],
        ["run", "list", "-R", "o/r", "--commit", "0123abcd", "--workflow", "CI build", "-L", "3"],
        ["api", "repos/o/r", "--jq", ".full_name"],
        ["api", "--hostname", "ghes.example.com", "repos/o/r/pulls?state=all&head=o%3Afix%2Fretry"],
        ["api", "repos/o/r/commits/abc/check-runs", "--jq", ".check_runs[] | [.name] | @tsv"],
        ["api", "--paginate", "--slurp", "repos/o/r/pulls", "--jq", ".[] | {n: .number}"],
        ["api", "-i", "repos/o/.github/contents/README.md"],
      ].map((args) => ({ args, command: args.join(" ") })),
    )("runs `$command` with only the environment the CLI needs", ({ args }) =>
      Effect.gen(function* () {
        const gh = yield* fakeGh("");
        // The CLI started by hand with only the variables ./gh passes, to measure what any
        // process gets on top on this machine (the launcher shell's PWD, macOS's
        // __CF_USER_TEXT_ENCODING, a test runner's file tracer re-adding LD_PRELOAD).
        const passed = readOnlyGhEnv(yield* HostProcess.Environment);
        yield* run("/usr/bin/env", [
          "-i",
          ...Object.entries(passed).map(([name, value]) => `${name}=${value}`),
          gh.path,
        ]);
        const result = yield* run(yield* script(gh), args);
        expect(result.stderr).toBe("");
        expect(result.exitCode).toBe(0);
        const [byHand, ran] = yield* gh.ran;
        expect(ran?.args).toEqual(args);
        const env = ran?.env ?? {};
        expect(env).toMatchObject({
          GH_PAGER: "cat",
          GH_PROMPT_DISABLED: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
          GH_TELEMETRY: "false",
          // git finds no repository and reads no config, so gh never falls back to a remote.
          GIT_DIR: "/dev/null",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        });
        const expected = new Set(Object.keys(byHand?.env ?? {}));
        expect(Object.keys(env).filter((name) => !expected.has(name))).toEqual([]);
        for (const name of Object.keys(PLANTED).filter((name) => name !== "GH_PAGER")) {
          expect(env[name]).toBeUndefined();
        }
      }).pipe(Effect.scoped),
    );

    it.effect.each(
      [
        // Other hosts, in every place a host can go.
        ["api", "--hostname", "evil.example", "repos/o/r"],
        ["api", "--hostname", "", "repos/o/r"],
        ["api", "--hostname", ".", "repos/o/r"],
        ["api", "--hostname", "expired.example.com", "user"],
        ["api", "https://evil.example/leak?text=thread"],
        ["api", "http://127.0.0.1:9/x"],
        ["pr", "checks", "http://evil.example/o/r/pull/1"],
        ["pr", "view", "https://github.com@evil.example/o/r/pull/1"],
        ["pr", "view", "https://github.com#@evil.example/o/r/pull/1"],
        ["repo", "view", "evil.example/o/r"],
        ["repo", "view", "github.com/o/r/extra"],
        ["pr", "list", "--repo", "evil.example/o/r"],
        ["pr", "list", "-R", "evil.example/o/r"],
        // A git@HOST:OWNER/REPO repository, which the CLI reads as a URL, in every position.
        ["pr", "list", "-R", "git@evil.example:o/r"],
        ["pr", "list", "--repo", "git@evil.example:o/r"],
        ["pr", "list", "--repo=git@evil.example:o/r"],
        ["repo", "view", "git@evil.example:o/r"],
        ["repo", "view", "ssh://git@evil.example/o/r"],
        ["repo", "view", "evil.example:o/r"],
        ["pr", "view", "git@evil.example:o/r"],
        ["pr", "checks", "-R", "git@evil.example:o/r", "1"],
        ["run", "list", "-R", "git@evil.example:o/r"],
        ["run", "view", "-R", "git@evil.example:o/r", "1"],
        // A full URL for gh api, which on github.com reaches the website, not the API.
        ["api", "https://github.com/o/r/releases/download/v1/x"],
        ["api", "https://api.github.com/repos/o/r"],
        ["api", "https://ghes.example.com/api/v3/repos/o/r/check-runs"],
        // No repository named, which sends the CLI to a git repository above the folder.
        ["pr", "list"],
        ["pr", "list", "--state", "all"],
        ["pr", "view", "1"],
        ["pr", "view", "fix/retry"],
        ["pr", "view"],
        ["pr", "view", "-R", "o/r"],
        ["pr", "checks", "1"],
        ["repo", "view"],
        ["repo", "view", "--json", "name"],
        ["run", "list"],
        ["run", "view", "1"],
        ["run", "view", "-R", "o/r"],
        // URLs that aren't a pull request's or a repository's own, which name no repository.
        ["pr", "view", "https://github.com/o/r/releases/download/v1/x"],
        ["pr", "view", "https://github.com/o/r/pull/1/files"],
        ["pr", "checks", "https://github.com/o/r"],
        ["repo", "view", "https://github.com/o/r/pull/1"],
        ["pr", "list", "-R", "https://github.com/o/r/tree/main"],
        // ~, which a shell turns into a home folder when the user exists.
        ["api", "~root"],
        ["api", "~t3-no-such-user"],
        ["api", "repos/~o/r"],
        ["api", "repos/o/r?x=~y"],
        ["api", "rate_limit", "--jq", "a=~root"],
        // Flags that save files in the CLI's cache folder.
        ["api", "--cache", "10m", "repos/o/r"],
        ["run", "view", "1", "-R", "o/r", "--log"],
        ["run", "view", "1", "-R", "o/r", "--log-failed"],
        // Flags that write, open a browser or never return, and forms the script doesn't parse.
        ["api", "-X", "POST", "repos/o/r/issues"],
        ["api", "--method", "GET", "repos/o/r"],
        ["api", "repos/o/r/pulls/42/merge", "-iX", "PUT"],
        ["api", "-iXPOST", "repos/o/r/issues"],
        ["api", "repos/o/r/issues/1/comments", "-if", "body=x"],
        ["api", "repos/o/r/issues", "-iF", "secret=@/etc/hosts"],
        ["api", "repos/o/r", "-iH", "X-Override:DELETE"],
        ["api", "repos/o/r/issues", "-f", "title=x"],
        ["api", "repos/o/r/issues", "--raw-field=title=x"],
        ["api", "repos/o/r/issues", "--input", "body.json"],
        ["api", "--verbose", "repos/o/r"],
        ["api", "--hostname=github.com", "repos/o/r"],
        ["pr", "view", "1", "--json=state"],
        ["pr", "view", "https://github.com/o/r/pull/1", "-cw"],
        ["pr", "list", "-dw"],
        ["run", "view", "1", "-vw"],
        ["pr", "view", "1", "--web"],
        ["pr", "checks", "1", "--watch"],
        ["run", "list", "-w", "ci.yml"],
        ["pr", "view", "1", "--template", "{{.}}"],
        ["pr", "view", "1", "--"],
        ["pr", "view", "--help"],
        // GraphQL takes changes.
        ["api", "graphql"],
        ["api", "/graphql"],
        ["api", "GRAPHQL"],
        ["api", "%67raphql"],
        ["api", "repos/../graphql"],
        ["api", "https://ghes.example.com/api/graphql"],
        // jq filters that read the environment or load modules.
        ["api", "rate_limit", "--jq", "env"],
        ["api", "rate_limit", "--jq", "env | keys"],
        ["api", "rate_limit", "--jq", "$ENV.PATH"],
        ["api", "rate_limit", "-q", "ENV"],
        ["api", "rate_limit", "--jq", 'import "x" as y; .'],
        ["api", "rate_limit", "--jq", 'include "x"; .'],
        // Values a shell expanded from file names, and glob characters it didn't.
        ["api", "/etc/hosts"],
        ["api", "repos/o/r", "/etc/hosts"],
        ["api", "rate_limit", "--jq", "/etc/hosts"],
        ["pr", "list", "--label", "/etc/hosts.equiv"],
        ["pr", "list", "--head", "../x"],
        ["api", "repos/o/r?x=*"],
        ["pr", "list", "--head", "fix*"],
        ["api", "repos/o/r?head=o:fix"],
        ["api", "repos/o/r/pulls?head=o%3Afix/retry"],
        ["api", "repos/o/r/pulls?state=open?x"],
        // Other commands, and values outside their forms.
        ["pr", "comment", "1", "--body", "x"],
        ["pr", "merge", "1"],
        ["auth", "token"],
        ["repo", "clone", "o/r"],
        ["issue", "list"],
        ["pr"],
        ["api"],
        [],
        ["pr", "view", "1", "2"],
        ["pr", "list", "x"],
        ["pr", "list", "-L", "1234567890123"],
        ["pr", "list", "--state", "draft"],
        ["pr", "list", "--author", "@me"],
        ["pr", "view", "1", "--json", "state,"],
        ["run", "list", "--status", "bogus"],
        ["run", "list", "--commit", "xyz"],
        ["api", "--cache", "forever", "repos/o/r"],
      ].map((args) => ({ args, command: args.join(" ") })),
    )("refuses `$command` before the CLI runs", ({ args }) =>
      refusedBeforeTheCli(args).pipe(Effect.scoped),
    );

    it.effect(
      "never repeats a refused value, which the shell may have expanded from file names",
      () =>
        Effect.gen(function* () {
          for (const args of [
            ["pr", "list", "--label", "/etc/hosts.equiv"],
            ["api", "repos/o/r", "/etc/hosts.equiv"],
            ["pr", "view", "/etc/hosts.equiv"],
            ["pr", "list", "--repo=/etc/hosts.equiv"],
            ["repo", "view", "git@evil.example:o/r"],
            ["api", "--hostname", "evil.example", "user"],
            ["/etc/hosts.equiv", "view"],
          ]) {
            const stderr = yield* refusedBeforeTheCli(args);
            expect(stderr).not.toContain("/etc/hosts.equiv");
            expect(stderr).not.toContain("evil.example");
          }
        }).pipe(Effect.scoped),
    );

    it.effect(
      "gives one refusal for anything wrong with the arguments, so it can't tell what a shell pattern matched",
      () =>
        Effect.gen(function* () {
          for (const shapes of [
            [
              ["pr", "view", "/etc/zz*"],
              ["pr", "view", "/etc/hosts"],
              ["pr", "view", "1", "/etc/hosts"],
              ["pr", "view", "1", "/etc/hosts", "/etc/hosts.equiv"],
              ["pr", "view"],
            ],
            [
              ["api", "/etc/zz*"],
              ["api", "repos/o/r", "/etc/zz*"],
              ["api", "repos/o/r", "/etc/hosts", "/etc/hosts.equiv"],
              ["api"],
              // ~user as bash leaves it when there is no such user, and as it expands it if there is.
              ["api", "~t3-no-such-user"],
              ["api", "/var/root"],
            ],
            [
              ["pr", "list", "-R", "o/r", "/etc/zz*"],
              ["pr", "list", "-R", "o/r", "/etc/hosts", "/etc/hosts.equiv"],
            ],
          ]) {
            const refusals = yield* Effect.forEach(shapes, (args) => refusedBeforeTheCli(args));
            expect(new Set(refusals).size).toBe(1);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("refuses everything when no GitHub host is signed in", () =>
      Effect.gen(function* () {
        for (const args of [
          ["pr", "view", "https://github.com/o/r/pull/1"],
          ["api", "repos/o/r"],
          ["api", "--hostname", "", "repos/o/r"],
        ]) {
          expect(yield* refusedBeforeTheCli(args, [])).toContain("any GitHub host");
        }
      }).pipe(Effect.scoped),
    );

    it.effect("reads only the hosts that are signed in when github.com isn't", () =>
      Effect.gen(function* () {
        const hosts = ["ghes.example.com"];
        yield* refusedBeforeTheCli(["api", "repos/o/r"], hosts);
        yield* refusedBeforeTheCli(["pr", "list", "-R", "o/r"], hosts);
        const gh = yield* fakeGh("");
        const args = ["api", "--hostname", "ghes.example.com", "user"];
        expect((yield* run(yield* script(gh, hosts), args)).exitCode).toBe(0);
        expect((yield* gh.ran).map((ran) => ran.args)).toEqual([args]);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses everything when the GitHub CLI is not installed", () =>
      Effect.gen(function* () {
        const gh = yield* fakeGh("");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(gh.binDir, "read-only-gh");
        yield* fs.writeFileString(
          file,
          readOnlyGhScript({ gh: null, hosts: ["github.com"], env: {} }),
        );
        yield* fs.chmod(file, 0o755);
        const result = yield* run(file, ["pr", "view", "https://github.com/o/r/pull/1"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("isn't installed");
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

    it.effect(
      "installs ./gh for the CLI on PATH and its signed-in hosts, leaving no folder beside it",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const gh = yield* fakeGh(SIGNED_IN);
          const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-brief-dir-" });
          const directory = path.join(parent, "claude-brief");
          yield* fs.makeDirectory(directory);
          const hostEnv = yield* HostProcess.Environment;
          const hosts = yield* installReadOnlyGh({
            directory,
            env: { ...hostEnv, PATH: `${gh.binDir}:${hostEnv.PATH ?? ""}` },
          });
          expect(hosts).toEqual(["github.com", "ghes.example.com"]);
          // No folder an agent could change into, and no staging folder left beside it.
          expect(yield* fs.readDirectory(directory)).toEqual(["gh"]);
          expect(yield* fs.readDirectory(parent)).toEqual(["claude-brief"]);
          const installed = path.join(directory, "gh");
          const allowed = yield* run(installed, ["api", "--hostname", "ghes.example.com", "user"]);
          expect(allowed.stdout).toBe("ran\n");
          const refused = yield* run(installed, ["api", "--hostname", "evil.example", "user"]);
          expect(refused.exitCode).not.toBe(0);
          expect((yield* gh.ran).map((ran) => ran.args)).toEqual([
            ["api", "--hostname", "ghes.example.com", "user"],
          ]);
        }).pipe(Effect.scoped),
    );
  });
});
