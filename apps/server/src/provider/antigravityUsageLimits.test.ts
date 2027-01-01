import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const USER_HOME = "/t3-test-user-home";

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const writeLoginLog = `echo 'I1213 18:43:30.899282       1 server_oauth.go:314] applyAuthResult: email=person@x.com, authMethod=consumer, quotaProject=' > "$2"`;

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly script: string;
  readonly version?: string | null;
  readonly signedIn?: boolean;
  readonly accountEmail?: string;
  readonly unified?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
  const profileDirectory = path.join(root, "profile");
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      input.accountEmail
        ? JSON.stringify({ id_token_email: input.accountEmail })
        : "instance-token",
    );
  }
  if (input.unified) {
    const token = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token-unified");
    yield* fs.writeFileString(token, JSON.stringify({ id_token_email: "active@example.com" }));
    yield* fs.writeFileString(`${token}-session`, "");
  }
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${input.script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
    executable: Effect.succeed({
      executablePath,
      version: input.version === undefined ? "1.5.22" : input.version,
    }),
  });
  return { ...usage, profileDirectory };
});

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected session quota request")),
      ),
    ),
  )((it) => {
    it.effect("reads `agy usage --json` with the instance's sign-in", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: [
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = "1" ] || exit 7`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            writeLoginLog,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(yield* usage.accountEmail).toBe("person@x.com");
        // Neither credential includes an email. Replacing it invalidates the CLI's last address.
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fs.writeFileString(
          path.join(usage.profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "another-token",
        );
        expect(yield* usage.accountEmail).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("discards an in-flight reading when an email-less token is replaced", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          script: [
            'if grep -q instance-token "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; then',
            '  echo replacement > "$(dirname "$0")/profile/antigravity-acp/antigravity-oauth-token"',
            `  printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            "else",
            "  echo 'Please sign in' >&2; exit 1",
            "fi",
          ].join("\n"),
        });
        const result = yield* usage.probe;
        expect(result.windows).toEqual([]);
        expect(result.unavailable?.message).toContain("Sign in");
      }).pipe(Effect.scoped),
    );

    it.effect("requires sign-in without probing the user's home when no profile token exists", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          signedIn: false,
          script: "exit 9",
        });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject({
          reason: "unsupported",
          message: expect.stringContaining("Sign in"),
        });
        expect(yield* usage.accountEmail).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    // mise 2026.12 resolves a shim's tool from its data dir under $HOME and exits 1 when it is missing.
    it.effect("reads usage when agy is a mise shim that needs the user's home", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-mise-home-" });
        const installed = path.join(userHome, ".local/share/mise/installs/agy/1.5.30/bin/agy");
        yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
        yield* fs.writeFileString(
          installed,
          [
            "#!/bin/sh",
            `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
            `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 8`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        );
        yield* fs.chmod(installed, 0o755);
        const mise = path.join(userHome, ".local/bin/mise");
        yield* fs.makeDirectory(path.dirname(mise), { recursive: true });
        yield* fs.writeFileString(
          mise,
          [
            "#!/bin/sh",
            `tool="\${MISE_DATA_DIR:-$HOME/.local/share/mise}/installs/agy/1.5.30/bin/agy"`,
            `if [ "$(basename "$0")" = mise ]; then [ "$1 $2" = "which agy" ] && [ -x "$tool" ] && echo "$tool" && exit 0; exit 1; fi`,
            `[ -x "$tool" ] || { echo "mise ERROR agy is not a valid shim." >&2; exit 1; }`,
            `exec "$tool" "$@"`,
          ].join("\n"),
        );
        yield* fs.chmod(mise, 0o755);
        const shim = path.join(userHome, ".local/share/mise/shims/agy");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.symlink(mise, shim);

        const profileDirectory = path.join(userHome, "profile");
        yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
          "instance-token",
        );
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: "oauth-personal",
          environment: {
            PATH: `${path.dirname(shim)}:${path.dirname(mise)}:/usr/bin:/bin`,
            HOME: userHome,
          },
          executable: Effect.succeed({ executablePath: shim, version: "1.5.30" }),
        });
        const limits = yield* usage.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(3);
      }).pipe(Effect.scoped),
    );

    it.effect("names the same account from a CLI reading and a live session reading", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const cli = yield* probeWith({
          accountEmail: "someone@example.com",
          script: `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
        });
        const session = yield* fixture();
        expect(yield* cli.probe).toMatchObject({ cliEmail: "someone@example.com" });
        expect(yield* session.probe).toMatchObject({ cliEmail: "someone@example.com" });
      }).pipe(Effect.scoped),
    );

    it.effect("uses the active unified sign-in even when the old account is still on disk", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({
          unified: true,
          version: "1.5.30",
          script: [
            `token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"`,
            `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 ] || exit 1`,
            `[ -f "$token-unified-session" ] && [ ! -e "$token" ] || exit 1`,
            `grep -q 'active@example.com' "$token-unified" || exit 1`,
            `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
          ].join("\n"),
        });
        expect((yield* usage.probe).windows).toHaveLength(3);
        expect(yield* usage.accountEmail).toBe("active@example.com");
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                    { id: "3p-daily", name: "Daily", window: "daily", remaining_fraction: 1 },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const usage = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        const limits = yield* usage.probe;
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Session"],
          ["gemini-weekly", "Weekly"],
          ["3p-5h", "Claude and GPT session"],
          ["3p-weekly", "Claude and GPT weekly"],
          ["3p-daily", "Claude and GPT Daily"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a managed account whose CLI directs the user to their administrator",
        script: `printf '%s' ${shellQuote(
          JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    description: "Contact your administrator for usage details.",
                    buckets: [],
                  },
                  { name: "Third-Party Models", buckets: [] },
                ],
              },
            },
          }),
        )}`,
        expected: { reason: "unsupported", message: expect.stringContaining("administrator") },
        externalUsage: {
          label: "Antigravity quota",
          url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
        },
      },
      {
        name: "an unexplained empty quota response",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}'`,
        expected: { reason: "probeFailed" },
      },
      {
        name: "a runtime older than 1.5.22",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
      {
        name: "full per-model buckets without a window or reset",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-a","remaining_fraction":1},{"id":"gemini-b","remaining_fraction":1}]}]}}}'`,
        expected: { reason: "unsupported" },
      },
    ])("reports $name as unavailable", ({ script, version, expected, externalUsage }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const usage = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        const limits = yield* usage.probe;
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
        expect(limits.externalUsage).toEqual(externalUsage);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "the token file's account",
        token: JSON.stringify({ token: { access_token: "a" }, id_token_email: " person@x.com " }),
        expected: "person@x.com",
      },
      {
        name: "nothing for an API key",
        authMethod: "gemini-api-key" as const,
        token: JSON.stringify({ id_token_email: "person@x.com" }),
        expected: undefined,
      },
      { name: "nothing without a token file", token: undefined, expected: undefined },
      { name: "nothing for malformed JSON", token: "{", expected: undefined },
      {
        name: "nothing for an empty email",
        token: JSON.stringify({ id_token_email: "" }),
        expected: undefined,
      },
    ])("reports $name as the account email", ({ token, authMethod, expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-email-" });
        if (token !== undefined) {
          yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
          yield* fs.writeFileString(
            path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
            token,
          );
        }
        const usage = yield* makeAntigravityUsageProbe({
          profileDirectory,
          authMethod: authMethod ?? "oauth-personal",
          environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
          executable: Effect.die("not spawned"),
        });
        expect(yield* usage.accountEmail).toBe(expected);
      }).pipe(Effect.scoped),
    );
  });
});

const summary = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        {
          bucketId: "gemini-weekly",
          window: "weekly",
          remainingFraction: 0.96,
          resetTime: "2026-10-12T19:41:43Z",
        },
        {
          bucketId: "gemini-5h",
          window: "5h",
          remainingFraction: 0.91,
          resetTime: "2026-10-09T16:06:01Z",
        },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        {
          bucketId: "3p-weekly",
          window: "weekly",
          remainingFraction: 0,
          resetTime: "2026-10-10T15:28:22Z",
        },
        {
          bucketId: "3p-5h",
          window: "5h",
          remainingFraction: 0.44,
          resetTime: "2026-10-09T16:06:30Z",
        },
      ],
    },
  ],
};

interface Session {
  readonly startedAt: string;
  readonly pid: number;
  /** `null` for a session whose language server has not logged its port yet. */
  readonly port: number | null;
  readonly email?: string;
}

/** The lines a 1.5 CLI writes at the top of `antigravity-acp/log/acp-server-<start>-<pid>.log`. */
const sessionLog = (session: Session) =>
  [
    `I1129 19:02:27.096444       1 serve.go:30] Starting ACP server (pid ${session.pid}, worker=false, isJetski=false)`,
    "I1129 19:02:27.104665      43 server.go:1320] Language server listening on random port at 49812 for HTTPS (gRPC)",
    ...(session.port === null
      ? []
      : [
          `I1129 19:02:27.104918      43 server.go:1328] Language server listening on random port at ${session.port} for HTTP`,
        ]),
    `I1129 19:02:27.107823      29 server_oauth.go:221] applyAuthResult: email=${session.email ?? "someone@example.com"}, authMethod=consumer, quotaProject=`,
    "",
  ].join("\n");

const fixture = Effect.fn("AntigravityUsageTest.fixture")(function* (
  options: {
    summary?: unknown;
    summaryByPort?: Record<string, unknown>;
    statusByPort?: Record<string, number>;
    sessions?: ReadonlyArray<Session>;
    livePids?: ReadonlyArray<number>;
    accountEmail?: string;
    authMethod?: "oauth-personal" | "oauth-business" | "gemini-api-key";
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fs.makeTempDirectoryScoped();
  const logDirectory = path.join(profileDirectory, "antigravity-acp", "log");
  yield* fs.makeDirectory(logDirectory, { recursive: true });
  if (options.accountEmail) {
    yield* fs.writeFileString(
      path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: options.accountEmail }),
    );
  }
  const sessions = options.sessions ?? [{ startedAt: "20261129_190227", pid: 4242, port: 49813 }];
  for (const session of sessions) {
    yield* fs.writeFileString(
      path.join(logDirectory, `acp-server-${session.startedAt}-${session.pid}.log`),
      sessionLog(session),
    );
  }
  const live = new Set(options.livePids ?? sessions.map((session) => session.pid));
  const requests: Array<string> = [];
  const http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests.push(request.url);
      return HttpClientResponse.fromWeb(
        request,
        Response.json(
          { response: options.summaryByPort?.[url.port] ?? options.summary ?? summary },
          { status: options.statusByPort?.[url.port] ?? 200 },
        ),
      );
    }),
  );
  const usage = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: options.authMethod ?? "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", HOME: USER_HOME },
    executable: Effect.succeed({ executablePath: "agy", version: "1.5.21" }),
    isProcessAlive: (pid) => live.has(pid),
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  return { ...usage, requests, live };
});

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("Antigravity subscription limits", () => {
  it.effect(
    "reads Gemini and shared Claude/GPT limits from a running session's language server",
    () =>
      Effect.gen(function* () {
        const { probe, accountEmail, requests } = yield* fixture();
        const limits = yield* probe;
        expect(requests).toEqual([
          "http://localhost:49813/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary",
        ]);
        expect(limits.unavailable).toBeUndefined();
        expect(yield* accountEmail).toBe("someone@example.com");
        const byId = new Map(limits.windows.map((window) => [window.id, window]));
        expect(byId.get("gemini-weekly")?.usedPercent).toBeCloseTo(4);
        expect(byId.get("gemini-5h")?.usedPercent).toBeCloseTo(9);
        expect(byId.get("3p-weekly")).toMatchObject({
          label: "Claude and GPT weekly",
          kind: "weekly",
          usedPercent: 100,
          windowDurationMins: 10080,
          resetsAt: "2026-10-10T15:28:22.000Z",
        });
        expect(byId.get("3p-5h")).toMatchObject({ kind: "session", windowDurationMins: 300 });
        expect(byId.get("3p-5h")?.usedPercent).toBeCloseTo(56);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("asks only live sessions for the signed-in account that logged a port", () =>
    Effect.gen(function* () {
      const { probe, requests } = yield* fixture({
        sessions: [
          { startedAt: "20261129_100000", pid: 100, port: 1111 },
          { startedAt: "20261129_110000", pid: 200, port: null },
          { startedAt: "20261129_120000", pid: 300, port: 3333 },
          { startedAt: "20261129_130000", pid: 400, port: 4444, email: "other@example.com" },
        ],
        accountEmail: "Someone@Example.com",
        livePids: [100, 200, 400],
      });
      expect((yield* probe).windows).toHaveLength(4);
      expect(requests.map((url) => new URL(url).port)).toEqual(["1111"]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("moves on to an older session when the newest cannot answer", () =>
    Effect.gen(function* () {
      const { probe, requests } = yield* fixture({
        sessions: [
          { startedAt: "20261129_100000", pid: 100, port: 1111 },
          { startedAt: "20261129_110000", pid: 200, port: 2222 },
          { startedAt: "20261129_120000", pid: 300, port: 3333 },
        ],
        statusByPort: { "3333": 503 },
        summaryByPort: { "2222": { groups: [] } },
      });
      expect((yield* probe).windows).toHaveLength(4);
      expect(requests.map((url) => new URL(url).port)).toEqual(["3333", "2222", "1111"]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("stays quiet before a first reading and keeps the last one after sessions end", () =>
    Effect.gen(function* () {
      const { probe, clear, requests, live } = yield* fixture({ livePids: [] });
      const before = yield* probe;
      expect(before.unavailable?.reason).toBe("unsupported");
      expect(requests).toEqual([]);

      live.add(4242);
      expect((yield* probe).windows).toHaveLength(4);

      live.delete(4242);
      // The provider keeps its published bars when a probe fails rather than being unsupported.
      const after = yield* probe;
      expect(after.unavailable?.reason).toBe("probeFailed");
      expect(after.windows).toEqual([]);

      yield* clear;
      expect((yield* probe).unavailable?.reason).toBe("unsupported");
      expect(requests).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("does not ask a session for API-key sign-ins, which have no subscription limits", () =>
    Effect.gen(function* () {
      const { probe, requests } = yield* fixture({ authMethod: "gemini-api-key" });
      expect((yield* probe).unavailable?.reason).toBe("unsupported");
      expect(requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  // Oracle: the 10:16 UTC payload and its narrow Workaround rule.
  it.effect("omits rolling resets for untouched summary buckets and keeps used Gemini resets", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          groups: [
            {
              buckets: [
                {
                  bucketId: "3p-5h",
                  window: "5h",
                  remainingFraction: 1,
                  resetTime: "2026-10-21T15:16:05Z",
                },
                {
                  bucketId: "3p-weekly",
                  window: "weekly",
                  remainingFraction: 1,
                  resetTime: "2026-10-28T10:16:05Z",
                },
                {
                  bucketId: "gemini-5h",
                  window: "5h",
                  remainingFraction: 0.848104,
                  resetTime: "2026-10-21T13:29:53Z",
                  description:
                    "You have used some of your 5-hour limit, it will fully refresh in 3 hours, 13 minutes.",
                },
                {
                  bucketId: "gemini-weekly",
                  window: "weekly",
                  remainingFraction: 0.9620177,
                  resetTime: "2026-10-28T08:29:53Z",
                  description:
                    "You have used some of your weekly limit, it will fully refresh in 6 days, 22 hours.",
                },
              ],
            },
          ],
        },
      });
      const limits = yield* probe;
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("3p-5h")).toEqual({
        id: "3p-5h",
        label: "Claude and GPT session",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      });
      expect(byId.get("3p-weekly")).toEqual({
        id: "3p-weekly",
        label: "Claude and GPT weekly",
        kind: "weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      });
      expect(byId.get("gemini-5h")?.resetsAt).toBe("2026-10-21T13:29:53.000Z");
      expect(byId.get("gemini-weekly")?.resetsAt).toBe("2026-10-28T08:29:53.000Z");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  // Oracle: keep descriptions, measured resets, and spent buckets.
  it.effect("keeps summary resets with a description, a distant reset, or no quota left", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            {
              bucketId: "described",
              window: "5h",
              remainingFraction: 1,
              description: "Reported reset",
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "distant",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T12:16:04Z",
            },
            {
              bucketId: "spent",
              window: "5h",
              remainingFraction: 0,
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "overfull",
              window: "5h",
              remainingFraction: 1.01,
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "empty-description",
              window: "5h",
              remainingFraction: 1,
              description: "",
              resetTime: "2026-10-21T15:16:04Z",
            },
          ],
        },
      });
      expect((yield* probe).windows.map(({ id, resetsAt }) => ({ id, resetsAt }))).toEqual([
        { id: "described", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "distant", resetsAt: "2026-10-28T12:16:04.000Z" },
        { id: "empty-description", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "overfull", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "spent", resetsAt: "2026-10-21T15:16:04.000Z" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  // Oracle: the 60-second tolerance applies to both known window lengths.
  it.effect("omits summary resets 59 seconds away but keeps resets 61 seconds away", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            {
              bucketId: "5h-before",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:15:05Z",
            },
            {
              bucketId: "5h-after",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:05Z",
            },
            {
              bucketId: "5h-edge",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:04Z",
            },
            {
              bucketId: "weekly-after",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:17:03Z",
            },
            {
              bucketId: "weekly-before",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:15:03Z",
            },
            {
              bucketId: "weekly-edge",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:15:04Z",
            },
          ],
        },
      });
      expect((yield* probe).windows.map(({ id, resetsAt }) => ({ id, resetsAt }))).toEqual([
        { id: "5h-after", resetsAt: "2026-10-21T15:17:05.000Z" },
        { id: "5h-before", resetsAt: undefined },
        { id: "5h-edge", resetsAt: undefined },
        { id: "weekly-after", resetsAt: undefined },
        { id: "weekly-before", resetsAt: "2026-10-28T10:15:03.000Z" },
        { id: "weekly-edge", resetsAt: undefined },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("labels Argon and Carbon quotas apart from the default Gemini quota", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summary: {
          groups: [
            ...summary.groups,
            {
              displayName: "Gemini 4 Argon",
              buckets: [
                { bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.6 },
              ],
            },
            {
              displayName: "Gemini 4 Carbon",
              buckets: [
                { bucketId: "gemini-carbon-wtu-weekly", window: "weekly", remainingFraction: 0.4 },
              ],
            },
            {
              displayName: " ",
              buckets: [{ bucketId: "gemini-carbon-5h", window: "5h", remainingFraction: 0.8 }],
            },
          ],
        },
      });
      const limits = yield* probe;
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("gemini-weekly")?.label).toBe("Weekly");
      expect(byId.get("gemini-argon-wtu-weekly")?.label).toBe("Gemini 4 Argon weekly");
      expect(byId.get("gemini-carbon-wtu-weekly")?.label).toBe("Gemini 4 Carbon weekly");
      expect(byId.get("gemini-carbon-5h")?.label).toBe("Gemini Carbon session");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.effect("skips disabled and missing fractions and clamps valid percentages", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            { bucketId: "disabled", remainingFraction: 0, disabled: true },
            { bucketId: "missing", resetTime: "2026-10-10T12:00:00Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 2, resetTime: "invalid" },
          ],
        },
      });
      expect((yield* probe).windows).toEqual([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Session",
          usedPercent: 0,
          windowDurationMins: 300,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
