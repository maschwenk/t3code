import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * How a brief agent runs the GitHub CLI: `./gh`, a script that accepts only listed read commands,
 * flags and value forms, for the hosts `gh auth status` reports as signed in, and runs the CLI
 * with none of the agent's environment. A refusal never repeats the refused value: the shell may
 * have expanded it from file names.
 */
export const READ_ONLY_GH = "./gh";

/** What the CLI needs to find its stored sign-in, taken from the server's environment. */
const PASSED_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"] as const;
// No pager, prompt, update check or telemetry, and a git that finds no repository and reads no
// config, so the CLI never falls back to a remote of some folder above the brief's.
const FIXED_ENV = {
  GH_PAGER: "cat",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_PROMPT_DISABLED: "1",
  GH_TELEMETRY: "false",
  GIT_DIR: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** The environment `./gh` gives the CLI: the sign-in variables above and nothing else. */
export function readOnlyGhEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const passed = PASSED_ENV.flatMap((name) => {
    const value = env[name];
    return value === undefined || value.length === 0 ? [] : [[name, value] as const];
  });
  return { ...Object.fromEntries(passed), ...FIXED_ENV };
}

const GhAuthStatus = Schema.Struct({
  hosts: Schema.Record(Schema.String, Schema.Array(Schema.Struct({ state: Schema.String }))),
});
const decodeGhAuthStatus = Schema.decodeUnknownOption(Schema.fromJsonString(GhAuthStatus));

// A host name with an optional port; nothing else is written into the script.
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;

const AUTH_STATUS_TIMEOUT = Duration.seconds(15);

/** The hosts `gh auth status` reports a working account on, or none when it can't tell. */
export const signedInGitHubHosts = Effect.fn("readOnlyGh.signedInGitHubHosts")(function* (
  gh: string,
  env: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // --no-refresh: checking must not rewrite stored tokens.
  const output = yield* spawner
    .string(ChildProcess.make(gh, ["auth", "status", "--json", "hosts", "--no-refresh"], { env }))
    .pipe(Effect.timeoutOption(AUTH_STATUS_TIMEOUT), Effect.orElseSucceed(Option.none<string>));
  const status = Option.flatMap(output, decodeGhAuthStatus);
  if (Option.isNone(status)) {
    yield* Effect.logWarning("gh auth status gave no hosts; a brief agent can't read GitHub", {
      gh,
    });
    return [];
  }
  return Object.entries(status.value.hosts).flatMap(([host, accounts]) => {
    const name = host.toLowerCase().replace(/\.$/, "");
    return HOST.test(name) && accounts.some((account) => account.state === "success") ? [name] : [];
  });
});

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const LETTERS = `${LOWER}${LOWER.toUpperCase()}`;
const DIGITS = "0123456789";
// What each kind of value may hold, spelled out so no locale widens a range, as the inside of a
// shell bracket expression: a final `-` is literal, and `&` and space are escaped. No `~`: the
// shell turns `~user` into that user's home folder, or leaves it when there is no such user.
const CHARS = {
  host: `${LOWER}${DIGITS}.:-`,
  name: `${LETTERS}${DIGITS}_.-`,
  branch: `${LETTERS}${DIGITS}_./-`,
  path: `${LETTERS}${DIGITS}_./-`,
  query: `${LETTERS}${DIGITS}_.=\\&%,+-`,
  login: `${LETTERS}${DIGITS}-`,
  label: `${LETTERS}${DIGITS}_.\\ -`,
  fields: `${LETTERS}${DIGITS},`,
  event: `${LOWER}_`,
  hex: `${DIGITS}abcdef`,
  flag: `${LETTERS}${DIGITS}-`,
};

type Kind =
  | "bool"
  | "fields"
  | "jq"
  | "repo"
  | "host"
  | "pr"
  | "number"
  | "branch"
  | "state"
  | "run-status"
  | "login"
  | "label"
  | "event"
  | "sha"
  | "endpoint";

interface Command {
  readonly flags: Readonly<Record<string, Kind>>;
  /** The one argument besides the flags, if the command takes one. */
  readonly argument?: Kind;
  readonly argumentRequired?: boolean;
  /**
   * When `-R` must name the repository, so the CLI never looks for one in a git repository above
   * the brief's folder: always, or unless the argument is a URL.
   */
  readonly repo?: "required" | "unless-url";
}

const OUTPUT: Readonly<Record<string, Kind>> = { "--json": "fields", "-q": "jq", "--jq": "jq" };
const REPO: Readonly<Record<string, Kind>> = { "-R": "repo", "--repo": "repo" };

/** Every command, flag and value form `./gh` accepts. */
const COMMANDS: Readonly<Record<string, Command>> = {
  "pr view": {
    flags: { ...OUTPUT, ...REPO, "-c": "bool", "--comments": "bool" },
    argument: "pr",
    argumentRequired: true,
    repo: "unless-url",
  },
  "pr checks": {
    flags: { ...OUTPUT, ...REPO, "--required": "bool" },
    argument: "pr",
    argumentRequired: true,
    repo: "unless-url",
  },
  "pr list": {
    flags: {
      ...OUTPUT,
      ...REPO,
      "-s": "state",
      "--state": "state",
      "-H": "branch",
      "--head": "branch",
      "-B": "branch",
      "--base": "branch",
      "-L": "number",
      "--limit": "number",
      "-A": "login",
      "--author": "login",
      "-l": "label",
      "--label": "label",
      "-d": "bool",
      "--draft": "bool",
    },
    repo: "required",
  },
  "repo view": { flags: OUTPUT, argument: "repo", argumentRequired: true },
  // No --log or --log-failed: they save the run's logs in the CLI's cache folder.
  "run view": {
    flags: {
      ...OUTPUT,
      ...REPO,
      "-j": "number",
      "--job": "number",
      "-a": "number",
      "--attempt": "number",
      "-v": "bool",
      "--verbose": "bool",
    },
    argument: "number",
    argumentRequired: true,
    repo: "required",
  },
  "run list": {
    flags: {
      ...OUTPUT,
      ...REPO,
      "-b": "branch",
      "--branch": "branch",
      "-L": "number",
      "--limit": "number",
      "-s": "run-status",
      "--status": "run-status",
      "-e": "event",
      "--event": "event",
      "-c": "sha",
      "--commit": "sha",
      "-u": "login",
      "--user": "login",
      "--workflow": "label",
    },
    repo: "required",
  },
  // No --cache: it saves answers in the CLI's cache folder.
  api: {
    flags: {
      "-q": "jq",
      "--jq": "jq",
      "--hostname": "host",
      "--paginate": "bool",
      "--slurp": "bool",
      "-i": "bool",
      "--include": "bool",
    },
    argument: "endpoint",
    argumentRequired: true,
  },
};

const commandCases = Object.entries(COMMANDS)
  .map(([name, command]) => {
    const flags = Object.entries(command.flags)
      .map(([flag, kind]) => `${flag}:${kind}`)
      .join(" ");
    return `    "${name}") flags='${flags}'; most=${command.argument === undefined ? 0 : 1}; least=${command.argumentRequired === true ? 1 : 0}; argument=${command.argument ?? "none"}; repo_rule=${command.repo ?? "none"} ;;`;
  })
  .join("\n");

/**
 * The `./gh` script: the CLI at `gh`, for read commands on `hosts` only, run with `env` (from
 * `readOnlyGhEnv`) as its whole environment.
 */
export function readOnlyGhScript(input: {
  readonly gh: string | null;
  readonly hosts: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}): string {
  const hosts = input.hosts.filter((host) => HOST.test(host));
  const hostList = hosts.join(", ");
  const env = Object.entries(input.env)
    .filter(([name]) => /^[A-Z_][A-Z0-9_]*$/.test(name))
    .map(([name, value]) => `${name}=${shellQuote(value)}`)
    .join(" ");
  return `#!/bin/sh
# Written by T3 Code for a CEO mode brief agent: the GitHub CLI's read commands, in forms checked
# one by one, for the GitHub hosts this machine is signed in to. Anything else is refused before
# the CLI runs, and the CLI gets none of the agent's environment.
set -f
gh=${shellQuote(input.gh ?? "")}
hosts=' ${hosts.join(" ")} '
host_count=${hosts.length}

refuse() {
  echo "./gh refused: $*" >&2
  exit 1
}

is_host() {
  case "$1" in "" | *[!${CHARS.host}]*) return 1 ;; esac
  case "$hosts" in *" $1 "*) return 0 ;; esac
  return 1
}

is_name() {
  case "$1" in "" | . | .. | -* | *[!${CHARS.name}]*) return 1 ;; esac
}

is_owner_repo() {
  case "$1" in */*/* | */ | /*) return 1 ;; */*) ;; *) return 1 ;; esac
  is_name "\${1%/*}" && is_name "\${1#*/}"
}

# GraphQL takes changes, so its endpoint is refused under any spelling.
not_graphql() {
  case "/$1/" in */[gG][rR][aA][pP][hH][qQ][lL]/*) return 1 ;; esac
}

# An https URL on a signed-in host with a plain path, left in $path: no user part, query or fragment.
is_url() {
  rest=\${1#https://}
  [ "$rest" != "$1" ] || return 1
  authority=\${rest%%/*}
  is_host "$authority" || return 1
  path=\${rest#"$authority"}
  case "$path" in /*) ;; *) return 1 ;; esac
  case "$path" in *//* | *..* | *[!${CHARS.path}]*) return 1 ;; esac
  not_graphql "$path"
}

# https://HOST/OWNER/REPO, which names the repository by itself.
is_repo_url() {
  is_url "$1" && is_owner_repo "\${path#/}"
}

# https://HOST/OWNER/REPO/pull/NUMBER, which names the repository by itself.
is_pr_url() {
  is_url "$1" || return 1
  pr_repo=\${path%/pull/*}
  [ "$pr_repo" != "$path" ] && is_owner_repo "\${pr_repo#/}" && is_number "\${path##*/pull/}"
}

# OWNER/REPO on github.com, HOST/OWNER/REPO, or its https URL, on a signed-in host.
is_repo() {
  case "$1" in
    https://*) is_repo_url "$1" ;;
    */*/*) is_host "\${1%%/*}" && is_owner_repo "\${1#*/}" ;;
    */*) is_host github.com && is_owner_repo "$1" ;;
    *) return 1 ;;
  esac
}

is_number() {
  case "$1" in "" | *[!0123456789]*) return 1 ;; esac
  [ \${#1} -le 12 ]
}

is_branch() {
  case "$1" in "" | -* | /* | .* | */ | *//* | *..* | *[!${CHARS.branch}]*) return 1 ;; esac
}

is_login() {
  case "$1" in "" | -* | *[!${CHARS.login}]*) return 1 ;; esac
}

is_label() {
  case "$1" in "" | -* | " "* | *[!${CHARS.label}]*) return 1 ;; esac
}

is_fields() {
  case "$1" in "" | ,* | *, | *,,* | *[!${CHARS.fields}]*) return 1 ;; esac
}

is_sha() {
  case "$1" in "" | *[!${CHARS.hex}]*) return 1 ;; esac
  [ \${#1} -ge 7 ] && [ \${#1} -le 40 ]
}

# jq could otherwise read the environment (env, $ENV) or load modules. No ~: bash turns the ~user
# in a=~user into that user's home folder.
is_jq() {
  case "$1" in "" | -* | /* | *"~"* | *../*) return 1 ;; esac
  case "$1" in *[eE][nN][vV]* | *[iI][mM][pP][oO][rR][tT]* | *[iI][nN][cC][lL][uU][dD][eE]*) return 1 ;; esac
}

# A path on the API with an optional query string. Never a full URL: on github.com one reaches the
# website, where each download of a release file adds to a count anyone can read.
is_endpoint() {
  base=\${1%%\\?*}
  query=\${1#"$base"}
  case "\${query#?}" in *[!${CHARS.query}]*) return 1 ;; esac
  case "$base" in "" | /* | *//* | *..* | *[!${CHARS.path}]*) return 1 ;; esac
  not_graphql "$base"
}

check() {
  case "$1" in
    fields) is_fields "$2" ;;
    jq) is_jq "$2" ;;
    repo) is_repo "$2" ;;
    host) is_host "$2" ;;
    pr) is_number "$2" || is_pr_url "$2" || is_branch "$2" ;;
    number) is_number "$2" ;;
    branch) is_branch "$2" ;;
    login) is_login "$2" ;;
    label) is_label "$2" ;;
    sha) is_sha "$2" ;;
    endpoint) is_endpoint "$2" ;;
    state) case "$2" in open | closed | merged | all) ;; *) return 1 ;; esac ;;
    run-status)
      case "$2" in
        queued | completed | in_progress | requested | waiting | pending | action_required | \\
          cancelled | failure | neutral | skipped | stale | startup_failure | success | timed_out) ;;
        *) return 1 ;;
      esac
      ;;
    event) case "$2" in "" | *[!${CHARS.event}]*) return 1 ;; esac ;;
    *) return 1 ;;
  esac
}

describe() {
  case "$1" in
    fields) echo "field names separated by commas" ;;
    jq) echo "a jq filter that doesn't read the environment, load modules or hold ~" ;;
    repo) echo "OWNER/REPO, HOST/OWNER/REPO or https://HOST/OWNER/REPO, on a signed-in host" ;;
    host) echo "one of the signed-in hosts (${hostList})" ;;
    pr) echo "a number or branch name with -R OWNER/REPO, or https://HOST/OWNER/REPO/pull/NUMBER on a signed-in host" ;;
    endpoint) echo "an API path such as repos/OWNER/REPO, with no leading / and no full URL (in a query, write : as %3A and / as %2F)" ;;
    *) echo "a plain $1" ;;
  esac
}

# Names a refused flag only when it can't be a file name the shell expanded.
shown() {
  case "$1" in *[!${CHARS.flag}]*) echo "That flag" ;; *) printf '%s\\n' "$1" ;; esac
}

# One message for anything wrong with the arguments besides the flags, so it says nothing about
# how many files a shell pattern among them matched.
bad_argument() {
  [ "$most" -gt 0 ] || refuse "gh $command takes no argument besides its flags."
  refuse "gh $command takes one argument besides its flags: $(describe "$argument")."
}

names() {
  list=
  for spec in $flags; do list="$list \${spec%%:*}"; done
  echo "$list"
}

validate() {
  command=
  case "$1" in
    api) command=api; shift ;;
    pr | repo | run) [ $# -ge 2 ] && command="$1 $2" && shift 2 ;;
  esac
  case "$command" in
${commandCases}
    *) refuse "it runs only gh pr view, pr checks, pr list, repo view, run view, run list and api." ;;
  esac
  count=0
  hostname=
  repo=
  positional=
  while [ $# -gt 0 ]; do
    arg=$1
    shift
    case "$arg" in
      -*)
        kind=
        for spec in $flags; do
          [ "\${spec%%:*}" != "$arg" ] || kind=\${spec#*:}
        done
        [ -n "$kind" ] || refuse "$(shown "$arg") isn't one of the flags ./gh allows for gh $command:$(names). Give one flag per argument, and each value as the next argument, not after =."
        [ "$kind" != bool ] || continue
        [ $# -gt 0 ] || refuse "$arg needs a value."
        check "$kind" "$1" || refuse "the value after $arg must be $(describe "$kind")."
        case "$arg" in --hostname) hostname=$1 ;; -R | --repo) repo=$1 ;; esac
        shift
        ;;
      *)
        count=$((count + 1))
        [ "$count" -le "$most" ] || bad_argument
        check "$argument" "$arg" || bad_argument
        positional=$arg
        ;;
    esac
  done
  [ "$count" -ge "$least" ] || bad_argument
  # Without a repository, the CLI would look for one in a git repository above the brief's folder.
  case "$repo_rule:$repo:$positional" in
    required::*) refuse "gh $command needs -R OWNER/REPO." ;;
    unless-url::https://*) ;;
    unless-url::*) refuse "gh $command needs -R OWNER/REPO, or the pull request's https URL." ;;
  esac
  # Without --hostname, gh api asks github.com.
  [ "$command" != api ] || [ -n "$hostname" ] || is_host github.com ||
    refuse "this machine isn't signed in to github.com; name a host with --hostname."
}

[ -n "$gh" ] || refuse "the GitHub CLI isn't installed."
[ "$host_count" -gt 0 ] || refuse "this machine isn't signed in to any GitHub host, so GitHub can't be read."
validate "$@"
exec /usr/bin/env -i ${env} "$gh" "$@"
`;
}

/**
 * Writes `./gh` into `directory` for the CLI found on `env`'s PATH and the hosts it is signed in
 * to with the environment `./gh` gives it. Returns those hosts. A copy left by an earlier write
 * stays if this one fails.
 */
export const installReadOnlyGh = Effect.fn("readOnlyGh.install")(function* (input: {
  readonly directory: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gh = yield* resolveCommandPath("gh", { env: input.env });
  const env = readOnlyGhEnv(input.env);
  const hosts = gh === null ? [] : yield* signedInGitHubHosts(gh, env);
  // Several briefs share the directory: each writes a whole script and renames it into place. It
  // is written beside the directory, which so holds no folder an agent could change into.
  yield* Effect.gen(function* () {
    const staging = yield* fileSystem.makeTempDirectoryScoped({
      directory: path.dirname(input.directory),
      prefix: `${path.basename(input.directory)}-gh-`,
    });
    const staged = path.join(staging, "gh");
    yield* fileSystem.writeFileString(staged, readOnlyGhScript({ gh, hosts, env }));
    yield* fileSystem.chmod(staged, 0o755);
    yield* fileSystem.rename(staged, path.join(input.directory, "gh"));
  }).pipe(
    Effect.scoped,
    Effect.catch((cause) =>
      Effect.logWarning("A brief agent's ./gh could not be written", { cause }),
    ),
  );
  return hosts;
});
