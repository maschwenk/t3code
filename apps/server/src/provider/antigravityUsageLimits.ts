import type { AntigravitySettings, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { isProcessAlive } from "../serverRuntimeState.ts";

export function antigravityUserAgent(platform: NodeJS.Platform, architecture: NodeJS.Architecture) {
  return `antigravity/hub/2.24.0 (aidev_client; os_type=${platform}; arch=${architecture}; cl=963137146)`;
}

const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);
const UserInfo = Schema.Struct({ id: Schema.NonEmptyString });
const Quota = Schema.Struct({
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
});
const Bucket = Schema.Struct({
  ...Quota.fields,
  bucketId: Schema.NonEmptyString,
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

const decodeUserInfo = Schema.decodeUnknownEffect(UserInfo);
const decodeSummary = Schema.decodeUnknownEffect(Summary);
const decodeLocalSummary = Schema.decodeUnknownEffect(LocalSummary);

function iso(value: string | undefined): string | undefined {
  const parsed = value ? DateTime.make(value) : Option.none();
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function quotaWindow(
  id: string,
  label: string,
  quota: typeof Quota.Type,
  kind: ServerProviderUsageWindow["kind"] = "other",
  windowDurationMins?: number,
): ServerProviderUsageWindow | undefined {
  if (quota.remainingFraction === undefined || !Number.isFinite(quota.remainingFraction)) {
    return undefined;
  }
  const resetsAt = iso(quota.resetTime);
  return {
    id,
    label,
    kind,
    usedPercent: (1 - Math.max(0, Math.min(1, quota.remainingFraction))) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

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

const sha256 = Effect.fnUntraced(function* (text: string) {
  const digest = yield* (yield* Digest.Digest).digest(
    Digest.sha256,
    new TextEncoder().encode(text),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

/** Keys an account by its Google ID, which matches across machines and hubs; refresh tokens do not. */
export const antigravityAccountFingerprint = (userInfo: unknown) =>
  decodeUserInfo(userInfo).pipe(Effect.flatMap((info) => sha256(`google-account\0${info.id}`)));

/** Windows from a `retrieveUserQuotaSummary` answer requested at `requestedAt`. */
export const antigravitySummaryWindows = (response: unknown, requestedAt: number) =>
  decodeSummary(response).pipe(Effect.map((summary) => summaryWindows(summary, requestedAt)));

function summaryWindows(summary: typeof Summary.Type, requestedAt: number) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = summary.groups?.some((group) => group.buckets?.length)
    ? summary.groups
    : [{ buckets: summary.buckets }];
  for (const group of groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      // Argon and Carbon are metered separately from the default Gemini buckets.
      const family = bucket.bucketId.startsWith("gemini-argon-")
        ? group.displayName?.trim() || "Gemini Argon"
        : bucket.bucketId.startsWith("gemini-carbon-")
          ? group.displayName?.trim() || "Gemini Carbon"
          : bucket.bucketId.startsWith("gemini-")
            ? "Gemini"
            : bucket.bucketId.startsWith("3p-")
              ? "Claude & GPT (shared)"
              : group.displayName?.trim() || bucket.bucketId;
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
      const window = quotaWindow(
        bucket.bucketId,
        `${family} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.displayName?.trim() || "Quota"}`,
        { ...bucket, resetTime: summaryResetTime(bucket, windowDurationMins, requestedAt) },
        weekly ? "weekly" : session ? "session" : "other",
        windowDurationMins,
      );
      if (window) windows.set(window.id, window);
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

/**
 * Reads limits from the language server inside a running Antigravity session, which fetches them
 * from Google itself. T3 never calls Google's internal APIs: Google has said that can flag the
 * account. Without a running session there is nothing to ask, so the last reading stays.
 */
export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly isProcessAlive?: (pid: number) => boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const crypto = yield* Digest.Digest;
  const isAlive = input.isProcessAlive ?? isProcessAlive;
  const logDirectory = path.join(input.profileDirectory, "antigravity-acp", "log");
  let hasReading = false;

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
      sessions.push({ port, email: head.match(SIGNED_IN_EMAIL)?.[1]?.toLowerCase() });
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

  const noSession = (checkedAt: string) =>
    // A failed probe keeps the last reading; before one, say nothing rather than warn.
    hasReading
      ? makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Antigravity limits refresh while an Antigravity session is running.",
        })
      : makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Antigravity limits appear once an Antigravity session runs.",
        });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    for (const session of yield* liveSessions) {
      const windows = yield* readSession(session.port).pipe(Effect.orElseSucceed(() => []));
      if (windows.length === 0) continue;
      hasReading = true;
      // An e-mail names the account the same way in every profile and environment.
      const account = session.email
        ? `google-account-email\0${session.email}`
        : `antigravity-profile\0${input.profileDirectory}`;
      return {
        ...makeUsageLimits({ checkedAt, windows }),
        credentialFingerprint: yield* sha256(account),
      };
    }
    return noSession(checkedAt);
  });
  const probe = read.pipe(
    Effect.provideService(Digest.Digest, crypto),
    Effect.timeout("30 seconds"),
    Effect.catch(() =>
      Effect.gen(function* () {
        return noSession(DateTime.formatIso(yield* DateTime.now));
      }),
    ),
  );
  return {
    probe,
    clear: Effect.sync(() => {
      hasReading = false;
    }),
  };
});
