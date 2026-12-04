import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitHubClient from "../shared/definition.ts";

const GIT_CONFIG_TTL = Duration.minutes(1);
const PROBED_WEB_HOST_TTL_MS = 5 * 60_000;

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/u;

function isManagedGitHubHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "github.com" || normalized.endsWith(".ghe.com");
}

function parseValidatedHost(
  raw: string,
): { readonly host: string; readonly hostname: string } | null {
  const trimmed = raw.trim();
  if (trimmed === "" || /[\s/@?#]/u.test(trimmed)) return null;
  const parsed = URL.parse(`https://${trimmed}`);
  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!HOSTNAME_LABEL.test(hostname)) return null;
  if (parsed.port !== "") {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return { host: parsed.host.toLowerCase(), hostname };
}

export function isManagedGitHubHost(raw: string): boolean {
  const parsed = parseValidatedHost(raw);
  if (parsed !== null) return isManagedGitHubHostname(parsed.hostname);
  return isManagedGitHubHostname(normalizeHost(raw).replace(/:\d+$/u, ""));
}

function parseRootHttpsHost(
  raw: string,
): { readonly host: string; readonly hostname: string } | null {
  const parsed = URL.parse(raw.trim());
  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    return null;
  }
  return parseValidatedHost(parsed.host);
}

function parseRootSourceHost(
  raw: string,
): { readonly host: string; readonly hostname: string; readonly https: boolean } | null {
  const trimmed = raw.trim();
  const httpsHost = parseRootHttpsHost(trimmed);
  if (httpsHost !== null) {
    // Git matches insteadOf prefixes literally and case-sensitively, so neither
    // `https://host:443/` nor `https://HOST/` rewrites `https://host/`.
    const canonicalPrefix = `https://${httpsHost.host}`;
    if (trimmed !== canonicalPrefix && trimmed !== `${canonicalPrefix}/`) return null;
    return { ...httpsHost, https: true };
  }
  if (trimmed.startsWith("ssh://")) {
    const parsed = URL.parse(trimmed);
    if (
      parsed === null ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      (parsed.pathname !== "" && parsed.pathname !== "/")
    ) {
      return null;
    }
    const validated = parseValidatedHost(parsed.hostname);
    if (validated === null) return null;
    const authority = trimmed.slice("ssh://".length).replace(/\/$/u, "");
    const hostPort = authority.includes("@")
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : authority;
    const rawHostname = hostPort.replace(/:\d+$/u, "");
    if (rawHostname !== validated.hostname) return null;
    return { ...validated, https: false };
  }
  const scp = /^[^@\s/:?#]+@([^@\s/:?#]+):$/u.exec(trimmed);
  if (scp?.[1] !== undefined) {
    const validated = parseValidatedHost(scp[1]);
    if (validated === null || scp[1] !== validated.host) return null;
    return { ...validated, https: false };
  }
  return null;
}

export interface GitHubHostRoutingTable {
  /** Maps canonical web host -> API/proxy host (e.g. `ghes.example.com` -> `ghes-proxy.example.com`). */
  readonly toApiHost: ReadonlyMap<string, string>;
  /** Reverse map for unambiguous proxy hosts (e.g. `ghes-proxy.example.com` -> `ghes.example.com`). */
  readonly toWebHost: ReadonlyMap<string, string>;
  /** Candidate web hosts when multiple `insteadOf` or configured entries target one proxy host. */
  readonly ambiguousWebHosts: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * Extracts root-origin HTTPS proxy rewrites from `git config --global --includes --get-regexp '^url\..*\.insteadof$'`.
 * Matches Git's `url.<base>.insteadOf` precedence (longest matching prefix wins; ties go to the
 * earliest `<base>` section seen) and never remaps `github.com` or `*.ghe.com`.
 */
export function parseGitInsteadOfHosts(stdout: string): ReadonlyMap<string, string> {
  type Candidate = {
    readonly proxyHost: string;
    readonly prefixLen: number;
    readonly baseOrder: number;
  };
  const baseOrder = new Map<string, number>();
  const httpsTargets = new Map<string, Candidate>();
  const sshTargets = new Map<string, Candidate>();
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^url\.(.+)\.insteadof\s+(.+)$/iu.exec(line.trim());
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const rawBase = match[1];
    let order = baseOrder.get(rawBase);
    if (order === undefined) {
      order = baseOrder.size;
      baseOrder.set(rawBase, order);
    }
    const proxy = parseRootHttpsHost(rawBase);
    if (proxy === null || isManagedGitHubHostname(proxy.hostname)) continue;
    const rawPrefix = match[2].trim();
    const source = parseRootSourceHost(rawPrefix);
    if (source === null || source.host === proxy.host || isManagedGitHubHostname(source.hostname)) {
      continue;
    }
    const targets = source.https ? httpsTargets : sshTargets;
    const next: Candidate = {
      proxyHost: proxy.host,
      prefixLen: rawPrefix.length,
      baseOrder: order,
    };
    const current = targets.get(source.host);
    if (
      current === undefined ||
      next.prefixLen > current.prefixLen ||
      (next.prefixLen === current.prefixLen && next.baseOrder < current.baseOrder)
    ) {
      targets.set(source.host, next);
    }
  }
  const merged = new Map<string, string>();
  for (const [webHost, candidate] of sshTargets) {
    merged.set(webHost, candidate.proxyHost);
  }
  for (const [webHost, candidate] of httpsTargets) {
    merged.set(webHost, candidate.proxyHost);
  }
  return merged;
}

export function buildHostRoutingTable(input: {
  readonly gitInsteadOf: ReadonlyMap<string, string>;
  readonly configured: Readonly<Record<string, string>>;
}): GitHubHostRoutingTable {
  const toApiHost = new Map<string, string>();
  for (const [rawWeb, rawApi] of input.gitInsteadOf) {
    const web = parseValidatedHost(rawWeb);
    const api = parseValidatedHost(rawApi);
    if (
      web === null ||
      api === null ||
      web.host === api.host ||
      isManagedGitHubHostname(web.hostname) ||
      isManagedGitHubHostname(api.hostname)
    ) {
      continue;
    }
    toApiHost.set(web.host, api.host);
  }
  const configuredByApi = new Map<string, Set<string>>();
  for (const [rawWeb, rawApi] of Object.entries(input.configured)) {
    const web = parseValidatedHost(rawWeb);
    const api = parseValidatedHost(rawApi);
    if (
      web === null ||
      api === null ||
      web.host === api.host ||
      isManagedGitHubHostname(web.hostname) ||
      isManagedGitHubHostname(api.hostname)
    ) {
      continue;
    }
    toApiHost.set(web.host, api.host);
    const existing = configuredByApi.get(api.host);
    if (existing === undefined) configuredByApi.set(api.host, new Set([web.host]));
    else existing.add(web.host);
  }
  const allByApi = new Map<string, Set<string>>();
  for (const [web, api] of toApiHost) {
    const existing = allByApi.get(api);
    if (existing === undefined) allByApi.set(api, new Set([web]));
    else existing.add(web);
  }
  const toWebHost = new Map<string, string>();
  const ambiguousWebHosts = new Map<string, ReadonlyArray<string>>();
  for (const [api, webs] of configuredByApi) {
    if (webs.size === 1) {
      toWebHost.set(api, [...webs][0]!);
    } else {
      ambiguousWebHosts.set(api, [...webs]);
    }
  }
  for (const [api, webs] of allByApi) {
    if (toWebHost.has(api) || ambiguousWebHosts.has(api)) continue;
    if (webs.size === 1) {
      toWebHost.set(api, [...webs][0]!);
    } else {
      ambiguousWebHosts.set(api, [...webs]);
    }
  }
  return { toApiHost, toWebHost, ambiguousWebHosts };
}

const EMPTY_TABLE: GitHubHostRoutingTable = {
  toApiHost: new Map(),
  toWebHost: new Map(),
  ambiguousWebHosts: new Map(),
};

export interface GitHubHostRoutingService {
  readonly apiHost: (host: string) => Effect.Effect<string>;
  /** Resolves `apiHost` against a caller-supplied settings snapshot so routing and credentials stay atomic. */
  readonly apiHostFromSettings: (
    host: string,
    settings: GitHubClient.GitHubSettings | undefined,
  ) => Effect.Effect<string>;
  readonly webHost: (host: string) => Effect.Effect<string>;
  readonly rememberWebHost: (apiHost: string, webHost: string) => Effect.Effect<void>;
  readonly snapshot: Effect.Effect<GitHubHostRoutingTable>;
}

const directService: GitHubHostRoutingService = {
  apiHost: (host) => Effect.succeed(normalizeHost(host)),
  apiHostFromSettings: (host) => Effect.succeed(normalizeHost(host)),
  webHost: (host) => Effect.succeed(normalizeHost(host)),
  rememberWebHost: () => Effect.void,
  snapshot: Effect.succeed(EMPTY_TABLE),
};

export const GitHubHostRouting = Context.Reference<GitHubHostRoutingService>(
  "@t3tools/source-control-github/server/GitHubHostRouting",
  { defaultValue: () => directService },
);

const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const probedWebHosts = new Map<
    string,
    { readonly webHost: string; readonly expiresAt: number }
  >();

  const gitInsteadOfCache = yield* Cache.make({
    capacity: 1,
    timeToLive: GIT_CONFIG_TTL,
    lookup: (_key: string) =>
      sourceControlHost.process
        .run({
          operation: "GitHubHostRouting.gitInsteadOf",
          command: "git",
          args: ["config", "--global", "--includes", "--get-regexp", "^url\\..*\\.insteadof$"],
          cwd: workingDirectory,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.map((output) =>
            output.exitCode === 0
              ? parseGitInsteadOfHosts(output.stdout)
              : new Map<string, string>(),
          ),
          Effect.orElseSucceed(() => new Map<string, string>()),
        ),
  });

  const readTable: Effect.Effect<GitHubHostRoutingTable> = Effect.gen(function* () {
    const [gitInsteadOf, settings, now] = yield* Effect.all([
      Cache.get(gitInsteadOfCache, "global"),
      sourceControlHost.settings.get.pipe(
        Effect.map((current) =>
          readSourceControlHostSettings(
            GitHubClient.settings,
            current.sourceControlHosts[GitHubClient.definition.kind],
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
      Clock.currentTimeMillis,
    ]);
    const built = buildHostRoutingTable({
      gitInsteadOf,
      configured: settings?.apiHosts ?? {},
    });
    if (probedWebHosts.size === 0 || built.ambiguousWebHosts.size === 0) {
      return built;
    }
    const toWebHost = new Map(built.toWebHost);
    const ambiguousWebHosts = new Map(built.ambiguousWebHosts);
    for (const [api, candidates] of built.ambiguousWebHosts) {
      const remembered = probedWebHosts.get(api);
      if (remembered === undefined) continue;
      if (remembered.expiresAt <= now) {
        probedWebHosts.delete(api);
        continue;
      }
      if (candidates.includes(remembered.webHost)) {
        toWebHost.set(api, remembered.webHost);
        ambiguousWebHosts.delete(api);
      }
    }
    return { toApiHost: built.toApiHost, toWebHost, ambiguousWebHosts };
  });

  return {
    apiHost: (rawHost: string) => {
      const normalized = parseValidatedHost(rawHost)?.host ?? normalizeHost(rawHost);
      if (isManagedGitHubHost(normalized)) return Effect.succeed(normalized);
      return Effect.map(readTable, (table) => table.toApiHost.get(normalized) ?? normalized);
    },
    apiHostFromSettings: (rawHost: string, settings: GitHubClient.GitHubSettings | undefined) => {
      const normalized = parseValidatedHost(rawHost)?.host ?? normalizeHost(rawHost);
      if (isManagedGitHubHost(normalized)) return Effect.succeed(normalized);
      return Effect.map(Cache.get(gitInsteadOfCache, "global"), (gitInsteadOf) => {
        const table = buildHostRoutingTable({
          gitInsteadOf,
          configured: settings?.apiHosts ?? {},
        });
        return table.toApiHost.get(normalized) ?? normalized;
      });
    },
    webHost: (rawHost: string) => {
      const normalized = parseValidatedHost(rawHost)?.host ?? normalizeHost(rawHost);
      if (isManagedGitHubHost(normalized)) return Effect.succeed(normalized);
      return Effect.map(readTable, (table) => table.toWebHost.get(normalized) ?? normalized);
    },
    rememberWebHost: Effect.fnUntraced(function* (rawApiHost: string, rawWebHost: string) {
      const api = parseValidatedHost(rawApiHost);
      const web = parseValidatedHost(rawWebHost);
      if (
        api === null ||
        web === null ||
        api.host === web.host ||
        isManagedGitHubHostname(api.hostname) ||
        isManagedGitHubHostname(web.hostname)
      ) {
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      probedWebHosts.set(api.host, {
        webHost: web.host,
        expiresAt: now + PROBED_WEB_HOST_TTL_MS,
      });
    }),
    snapshot: readTable,
  } satisfies GitHubHostRoutingService;
});

export const layer = Layer.effect(GitHubHostRouting, make);
