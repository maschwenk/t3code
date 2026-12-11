import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/**
 * How a brief agent runs the GitHub CLI: `./gh`, a script that passes on only read commands for
 * the hosts `gh auth status` reports as signed in. It checks the real arguments and environment,
 * which a pattern on the command text can't: a URL, `HOST/OWNER/REPO`, `--hostname` or `GH_HOST`
 * can point the CLI at another server, and a GET to one can carry thread text out.
 */
export const READ_ONLY_GH = "./gh";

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

/** The `./gh` script: the CLI at `gh`, for read commands on `hosts` only. */
export function readOnlyGhScript(input: {
  readonly gh: string | null;
  readonly hosts: ReadonlyArray<string>;
}): string {
  const hosts = input.hosts.filter((host) => HOST.test(host));
  return `#!/bin/sh
# Written by T3 Code for a CEO mode brief agent: the GitHub CLI's read commands, for the GitHub
# hosts this machine is signed in to. Anything else is refused before the CLI runs.
gh=${shellQuote(input.gh ?? "")}
hosts=' ${hosts.join(" ")} '

refuse() {
  echo "./gh refused: $*" >&2
  exit 1
}

check_host() {
  host=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  host=\${host%.}
  case "$hosts" in
    *" $host "*) ;;
    *) refuse "$1 is not a GitHub host this machine is signed in to." ;;
  esac
}

check_url() {
  rest=\${1#*://}
  authority=\${rest%%[/?#]*}
  check_host "\${authority##*@}"
}

# A repository given as OWNER/REPO, HOST/OWNER/REPO or a URL.
check_repo() {
  case "$1" in
    *://*) check_url "$1" ;;
    */*/*) check_host "\${1%%/*}" ;;
  esac
}

[ -n "$gh" ] || refuse "the GitHub CLI is not installed."
case "$1 $2" in
  "pr view" | "pr checks" | "pr list" | "repo view" | "run view" | "run list" | "api "*) ;;
  *) refuse "gh $1 $2 is not one of the read commands this agent may run." ;;
esac
[ -z "\${GH_HOST-}" ] || check_host "$GH_HOST"
[ -z "\${GH_REPO-}" ] || check_repo "$GH_REPO"
# Programs the CLI could start besides itself.
unset GH_PAGER PAGER GH_BROWSER BROWSER GH_EDITOR EDITOR VISUAL

command="$1 $2"
expect=
for arg in "$@"; do
  case "$expect" in
    host) check_host "$arg" ;;
    repo) check_repo "$arg" ;;
  esac
  expect=
  case "$arg" in
    *://*) check_url "$arg" ;;
  esac
  case "$arg" in
    --hostname) expect=host ;;
    --hostname=*) check_host "\${arg#--hostname=}" ;;
    -R | --repo) expect=repo ;;
    --repo=*) check_repo "\${arg#--repo=}" ;;
    -w | --web | --web=* | --watch | --watch=*) refuse "$arg opens a browser or never returns." ;;
    -[!-]?*) refuse "give short flags one at a time, each value as its own argument: $arg" ;;
  esac
  case "$command" in
    "repo view")
      case "$arg" in
        -*) ;;
        */*/*) check_repo "$arg" ;;
      esac
      ;;
    "api "*)
      case "$arg" in
        -X | --method | --method=* | -f | -F | --field | --field=* | --raw-field | --raw-field=* | \\
          --input | --input=* | -H | --header | --header=*)
          refuse "gh api $arg can send a request that changes something." ;;
      esac
      # GraphQL takes mutations under any spelling of its endpoint.
      case "$(printf '%s' "$arg" | tr '[:upper:]' '[:lower:]')" in
        graphql | graphql[/?#]* | */graphql | */graphql[/?#]*)
          refuse "gh api $arg reaches GraphQL, which can change things." ;;
      esac
      ;;
  esac
done
exec "$gh" "$@"
`;
}

/**
 * Writes `./gh` into `directory` for the CLI found on `env`'s PATH and the hosts it is signed in
 * to. Returns those hosts. A copy left by an earlier write stays if this one fails.
 */
export const installReadOnlyGh = Effect.fn("readOnlyGh.install")(function* (input: {
  readonly directory: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gh = yield* resolveCommandPath("gh", { env: input.env });
  const hosts = gh === null ? [] : yield* signedInGitHubHosts(gh, input.env);
  // Several briefs share the directory: each writes a whole script and renames it into place.
  yield* Effect.gen(function* () {
    const staging = yield* fileSystem.makeTempDirectoryScoped({
      directory: input.directory,
      prefix: "gh-",
    });
    const staged = path.join(staging, "gh");
    yield* fileSystem.writeFileString(staged, readOnlyGhScript({ gh, hosts }));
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
