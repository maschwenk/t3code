import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import { isProcessAlive } from "../serverRuntimeState.ts";
import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

const Bucket = Schema.Struct({
  bucketId: Schema.NonEmptyString,
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});
const Summary = Schema.Struct({
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        displayName: Schema.optional(Schema.String),
        buckets: Schema.optional(Schema.Array(Bucket)),
      }),
    ),
  ),
  buckets: Schema.optional(Schema.Array(Bucket)),
});
const LocalSummary = Schema.Struct({ response: Summary });

const decodeLocalSummary = Schema.decodeUnknownEffect(LocalSummary);

function summaryResetTime(
  bucket: typeof Bucket.Type,
  windowDurationMins: number | undefined,
  requestedAt: number,
): string | undefined {
  // Untouched summary buckets report a rolling full-window reset.
  const untouched =
    bucket.remainingFraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(Date.parse(bucket.resetTime ?? "") - requestedAt - windowDurationMins * 60_000) <=
      60_000;
  return untouched ? undefined : bucket.resetTime;
}

function summaryWindows(summary: typeof Summary.Type, requestedAt: number) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = summary.groups?.some((group) => group.buckets?.length)
    ? summary.groups
    : [{ buckets: summary.buckets }];
  for (const group of groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remainingFraction;
      if (bucket.disabled || fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      // Argon and Carbon are metered separately from the default Gemini buckets.
      const family = bucket.bucketId.startsWith("gemini-argon-")
        ? group.displayName?.trim() || "Gemini Argon"
        : bucket.bucketId.startsWith("gemini-carbon-")
          ? group.displayName?.trim() || "Gemini Carbon"
          : bucket.bucketId.startsWith("gemini-")
            ? "Gemini"
            : bucket.bucketId.startsWith("3p-")
              ? "Claude and GPT"
              : group.displayName?.trim() || bucket.bucketId;
      const reset = DateTime.make(summaryResetTime(bucket, window?.mins, requestedAt) ?? "");
      windows.set(bucket.bucketId, {
        id: bucket.bucketId,
        kind: window?.kind ?? "other",
        label: windowLabel(family, window, bucket.displayName),
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return [...windows.values()];
}

const SESSION_LOG = /^acp-server-\d{8}_\d{6}-(\d+)\.log$/;
const LANGUAGE_SERVER_HTTP_PORT = /Language server listening on random port at (\d+) for HTTP$/m;
const SIGNED_IN_EMAIL = /applyAuthResult: email=([^,\s]+)/;
// Both lines sit in the first ~10 KB of a session log.
const LOG_HEAD_BYTES = 64 * 1024;
const MAX_SESSIONS = 4;
const QUOTA_SUMMARY_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;

const UPDATE_MESSAGE = `Antigravity limits refresh while a session is running. Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to refresh without a session.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          description: Schema.optional(Schema.Unknown),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

const windowLabel = (
  family: string,
  window: (typeof WINDOWS)[string] | undefined,
  name: string | undefined,
) =>
  window && family.toLowerCase() === "gemini"
    ? window.label
    : `${family} ${window?.kind ?? (name?.trim() || "quota")}`;

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const { groups } = decoded.value.command.data;
  // Managed accounts can return SUCCESS with instructions instead of quota readings.
  // An unexplained empty result is still a failed probe, so it preserves the last good limits.
  if (
    groups.every((group) => group.buckets?.length === 0) &&
    groups.some(
      ({ description }) =>
        typeof description === "string" &&
        /contact your administrator for usage details/i.test(description),
    )
  ) {
    return {
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message:
          "Google does not report remaining quota for this account. Ask your administrator for usage details.",
      }),
      externalUsage: {
        label: "Antigravity quota",
        url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
      },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  let skipped = false;
  for (const group of groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      // Accounts without pooled quota, such as Pay-as-you-go, get a full per-model bucket with
      // no window or reset for every model. Those rows measure nothing.
      if (!bucket.window && !resetsAt && fraction >= 1) {
        skipped = true;
        continue;
      }
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: windowLabel(family, window, bucket.name),
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : skipped
      ? makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" })
      : makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Antigravity did not return usable quota information.",
        });
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const profile = path.join(input.profileDirectory, "antigravity-acp");
  const legacy = "antigravity-oauth-token";
  const unified = `${legacy}-unified`;
  const marker = `${unified}-session`;
  const allowUnified = ["", "1", "true", "on"].includes(
    (input.environment.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  // agy 1.5.30 can keep both accounts. Only the session marker selects the unified one.
  const activeToken = Effect.gen(function* () {
    if (allowUnified && (yield* fs.exists(path.join(profile, marker)))) return unified;
    return (yield* fs.exists(path.join(profile, legacy))) ? legacy : undefined;
  });
  const tokenIdentity = Effect.fn("AntigravityUsage.tokenIdentity")(function* (file: string) {
    const text = yield* fs.readFileString(file);
    // The CLI can report an address absent from the file. Keep it only for these exact contents.
    const fingerprint = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)),
    );
    const email =
      Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined;
    return { email, fingerprint };
  });
  const signIn = Effect.gen(function* () {
    const token = yield* activeToken;
    const file = token && path.join(profile, token);
    const stored = file && (yield* fs.exists(file)) ? yield* tokenIdentity(file) : undefined;
    return { token, fingerprint: stored?.fingerprint, email: stored?.email };
  });
  let lastRead: Effect.Success<typeof signIn> | undefined;

  // Older builds left a copy in the persistent usage home.
  const removeOldCopy = fs
    .remove(path.join(input.profileDirectory, "usage-home", ".gemini", "antigravity-cli", legacy), {
      force: true,
    })
    .pipe(Effect.ignore);

  // A running session can identify its own quotas even when the CLI has no profile sign-in.
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const isAlive = input.isProcessAlive ?? isProcessAlive;
  const logDirectory = path.join(profile, "log");

  const readLogHead = (file: string) =>
    Stream.runCollect(fs.stream(file, { bytesToRead: LOG_HEAD_BYTES })).pipe(
      Effect.map((chunks) => {
        const decoder = new TextDecoder();
        return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("");
      }),
    );

  /** Each session log names its process; only a live one still serves the port it logged. */
  const liveSessions = Effect.gen(function* () {
    const names = yield* fs.readDirectory(logDirectory).pipe(Effect.orElseSucceed(() => []));
    const sessions: Array<{ readonly port: number; readonly email: string | undefined }> = [];
    for (const name of names.toSorted().toReversed()) {
      if (sessions.length === MAX_SESSIONS) break;
      const pid = Number(name.match(SESSION_LOG)?.[1]);
      if (!Number.isInteger(pid) || !isAlive(pid)) continue;
      const head = yield* readLogHead(path.join(logDirectory, name)).pipe(
        Effect.orElseSucceed(() => ""),
      );
      const port = Number(head.match(LANGUAGE_SERVER_HTTP_PORT)?.[1]);
      if (!Number.isInteger(port) || port <= 0 || port > 65_535) continue;
      sessions.push({ port, email: head.match(SIGNED_IN_EMAIL)?.[1] });
    }
    return sessions;
  });

  const readSession = Effect.fn("AntigravityUsageProbe.readSession")(function* (port: number) {
    const requestedAt = yield* Clock.currentTimeMillis;
    const response = yield* client
      .execute(
        HttpClientRequest.post(`http://localhost:${port}${QUOTA_SUMMARY_PATH}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({}),
        ),
      )
      .pipe(
        Effect.flatMap((response) => response.json),
        Effect.timeout("10 seconds"),
      );
    return summaryWindows((yield* decodeLocalSummary(response)).response, requestedAt);
  });

  /** For sign-ins `agy usage` cannot read. `message` says what would let it. */
  const readLiveSession = Effect.fn("AntigravityUsageProbe.readLiveSession")(function* (
    checkedAt: string,
    message: string,
  ) {
    const current = yield* signIn;
    const account = current.email?.toLowerCase();
    for (const session of yield* liveSessions) {
      if (account && session.email?.toLowerCase() !== account) continue;
      const windows = yield* readSession(session.port).pipe(Effect.orElseSucceed(() => []));
      if (windows.length === 0) continue;
      lastRead = { ...current, email: session.email };
      const limits: ServerProviderUsageLimits = {
        checkedAt,
        windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows),
      };
      return { ...limits, cliEmail: session.email };
    }
    // The provider keeps its published bars when a probe fails, so the account's last reading
    // stays up between sessions.
    const kept =
      lastRead?.token === current.token && lastRead?.fingerprint === current.fingerprint
        ? lastRead
        : undefined;
    lastRead = kept;
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: kept ? "probeFailed" : "unsupported",
      message,
    });
  });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    yield* removeOldCopy;
    const token = yield* activeToken;
    // Sessions force profile-local file token storage, so a missing profile token must not fall
    // through to the host Keychain or a terminal login. A session already running in this profile
    // still answers for its own account.
    if (!token || (token === unified && !(yield* fs.exists(path.join(profile, token))))) {
      return yield* readLiveSession(checkedAt, SIGN_IN_MESSAGE);
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return yield* readLiveSession(checkedAt, UPDATE_MESSAGE);
    }
    const usageHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const logFile = path.join(usageHome, "usage.log");
    const dir = path.join(usageHome, ".gemini", "antigravity-cli");
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    const copy = path.join(dir, token);
    yield* fs.copyFile(path.join(profile, token), copy);
    yield* fs.chmod(copy, 0o600);
    if (token === unified) yield* fs.writeFileString(path.join(dir, marker), "");
    const stored = yield* tokenIdentity(copy);
    const env = antigravityUsageEnvironment(platform, input.environment, usageHome, caBundlePath);
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(executable.executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    // The CLI used a private copy. A session may have replaced the original while it ran,
    // even when neither credential carries an email.
    if (
      (yield* activeToken) !== token ||
      (yield* tokenIdentity(path.join(profile, token))).fingerprint !== stored.fingerprint
    ) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }
    if (Number(exitCode) === 0) {
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt);
      if (limits.unavailable?.reason === "probeFailed") return limits;

      // The JSON omits identity; prefer this invocation's auth log over a token file without an email.
      const log = yield* collectUint8StreamText({
        stream: fs.stream(logFile, { bytesToRead: 256 * 1024 }),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const email =
        log?.text.match(
          /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
        )?.[1] ?? stored.email;
      lastRead = { token, fingerprint: stored.fingerprint, email };
      return { ...limits, cliEmail: email };
    }
    if (/please sign in/i.test(stderr.text)) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return yield* readLiveSession(checkedAt, UPDATE_MESSAGE);
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business")
        return undefined;
      const current = yield* signIn;
      return lastRead &&
        lastRead.token === current.token &&
        lastRead.fingerprint === current.fingerprint
        ? lastRead.email
        : current.email;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    clear: Effect.gen(function* () {
      lastRead = undefined;
      yield* removeOldCopy;
    }),
  };
});
