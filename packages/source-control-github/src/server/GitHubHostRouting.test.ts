import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubHostRouting from "./GitHubHostRouting.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

describe("GitHubHostRouting", () => {
  it("extracts root-origin HTTPS proxy rewrites from git insteadOf config using first-match precedence", () => {
    const map = GitHubHostRouting.parseGitInsteadOfHosts(
      [
        "url.https://ghes-proxy.example.com/.insteadof https://ghes.example.com/",
        "url.https://second-proxy.example.com/.insteadof https://ghes.example.com/",
        "url.https://ghes-proxy.example.com/.insteadof git@ghes.example.com:",
        "url.https://ghes-proxy.example.com/.insteadof ssh://git@ghes.example.com/",
        "url.https://mirror.example.com/.insteadof https://github.com/",
        "url.https://mirror.example.com/.insteadof https://github.com:443/",
        "url.https://mirror.example.com/.insteadof https://acme.ghe.com/",
        "url.https://github.com/.insteadof https://ghes-to-dotcom.example.com/",
        "url.https://proxy.example.com/subpath/.insteadof https://sub.example.com/",
        "url.https://ssh-only-proxy.example.com/.insteadof git@ssh-only.example.com:",
      ].join("\n"),
    );

    assert.strictEqual(map.get("ghes.example.com"), "ghes-proxy.example.com");
    assert.strictEqual(map.get("ssh-only.example.com"), "ssh-only-proxy.example.com");
    assert.isUndefined(map.get("github.com"));
    assert.isUndefined(map.get("acme.ghe.com"));
    assert.isUndefined(map.get("ghes-to-dotcom.example.com"));
    assert.isUndefined(map.get("sub.example.com"));
  });

  it("matches Git url.*.insteadOf precedence (longest prefix, then earliest rewrite target)", () => {
    const interleaved = GitHubHostRouting.parseGitInsteadOfHosts(
      [
        "url.https://first.example/.insteadof https://other.example/",
        "url.https://second.example/.insteadof https://ghes.example.com/",
        "url.https://first.example/.insteadof https://ghes.example.com/",
      ].join("\n"),
    );
    assert.strictEqual(interleaved.get("ghes.example.com"), "first.example");

    const slashLength = GitHubHostRouting.parseGitInsteadOfHosts(
      [
        "url.https://short.example/.insteadof https://ghes.example.com",
        "url.https://long.example/.insteadof https://ghes.example.com/",
      ].join("\n"),
    );
    assert.strictEqual(slashLength.get("ghes.example.com"), "long.example");

    const explicitDefaultPort = GitHubHostRouting.parseGitInsteadOfHosts(
      [
        "url.https://real-proxy.example/.insteadof https://ghes.example.com/",
        "url.https://port443-proxy.example/.insteadof https://ghes.example.com:443/",
        "url.https://upper-https.example/.insteadof https://UPPER.example.com/",
        "url.https://upper-ssh.example/.insteadof ssh://git@UPPER-SSH.example.com/",
        "url.https://upper-scp.example/.insteadof git@UPPER-SCP.example.com:",
        "url.https://query-ssh.example/.insteadof ssh://git?profile@query-ssh.example.com/",
        "url.https://hash-ssh.example/.insteadof ssh://git#frag@hash-ssh.example.com/",
      ].join("\n"),
    );
    assert.strictEqual(explicitDefaultPort.get("ghes.example.com"), "real-proxy.example");
    assert.isUndefined(explicitDefaultPort.get("upper.example.com"));
    assert.isUndefined(explicitDefaultPort.get("upper-ssh.example.com"));
    assert.isUndefined(explicitDefaultPort.get("upper-scp.example.com"));
    assert.isUndefined(explicitDefaultPort.get("query-ssh.example.com"));
    assert.isUndefined(explicitDefaultPort.get("hash-ssh.example.com"));
  });

  it("lets explicit settings override gitconfig, disambiguate shared proxies, and reject invalid or managed hosts", () => {
    const table = GitHubHostRouting.buildHostRoutingTable({
      gitInsteadOf: new Map([
        ["ghes-a.example.com", "shared-proxy.example.com"],
        ["ghes-b.example.com", "shared-proxy.example.com"],
        ["ghes-c.example.com", "old-proxy.example.com"],
        ["ghes-d.example.com", "explicit-proxy.example.com"],
        ["stale.example.com", "explicit-proxy.example.com"],
      ]),
      configured: {
        "ghes-c.example.com": "new-proxy.example.com",
        "ghes-d.example.com": "explicit-proxy.example.com",
        "github.com": "evil-proxy.example.com",
        "github.com:443": "evil-proxy.example.com",
        "acme.ghe.com:443": "evil-proxy.example.com",
        "bad-port.example.com": "proxy.example.com:99999",
        "managed-target.example.com": "github.com",
      },
    });

    assert.strictEqual(table.toApiHost.get("ghes-c.example.com"), "new-proxy.example.com");
    assert.strictEqual(table.toWebHost.get("new-proxy.example.com"), "ghes-c.example.com");
    assert.strictEqual(table.toWebHost.get("explicit-proxy.example.com"), "ghes-d.example.com");
    assert.strictEqual(table.toApiHost.get("ghes-a.example.com"), "shared-proxy.example.com");
    assert.strictEqual(table.toApiHost.get("ghes-b.example.com"), "shared-proxy.example.com");
    assert.isUndefined(table.toWebHost.get("shared-proxy.example.com"));
    expect(table.ambiguousWebHosts.get("shared-proxy.example.com")).toEqual([
      "ghes-a.example.com",
      "ghes-b.example.com",
    ]);
    assert.isUndefined(table.toApiHost.get("github.com"));
    assert.isUndefined(table.toApiHost.get("github.com:443"));
    assert.isUndefined(table.toApiHost.get("acme.ghe.com"));
    assert.isUndefined(table.toApiHost.get("bad-port.example.com"));
    assert.isUndefined(table.toApiHost.get("managed-target.example.com"));
    assert.isUndefined(table.toWebHost.get("github.com"));
  });

  it.effect(
    "routes credentials, REST, GraphQL, and remote discovery for a proxied Enterprise Server host",
    () =>
      Effect.gen(function* () {
        const ghCalls: Array<ReadonlyArray<string>> = [];
        const httpUrls: Array<string> = [];
        const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
          Effect.sync(() => {
            if (input.command === "git" && input.args.includes("--get-regexp")) {
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout:
                  "url.https://ghes-proxy.example.com/.insteadof https://ghes.example.com/\n" +
                  "url.https://ghes-proxy.example.com/.insteadof git@ghes.example.com:\n",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }
            if (input.command === "gh") {
              ghCalls.push(input.args);
              const host = input.args[input.args.indexOf("--hostname") + 1];
              return {
                exitCode: ChildProcessSpawner.ExitCode(host === "ghes-proxy.example.com" ? 0 : 1),
                stdout: host === "ghes-proxy.example.com" ? "proxy-token\n" : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          });

        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            httpUrls.push(request.url);
            if (request.url.endsWith("/api/v3/user")) {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ login: "octocat" }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  data: {
                    search: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          __typename: "PullRequest",
                          id: "PR_4",
                          number: 4,
                          title: "Proxied PR",
                          url: "https://ghes.example.com/acme/web/pull/4",
                          author: {
                            __typename: "User",
                            login: "octocat",
                            name: "Octo Cat",
                            avatarUrl: "https://ghes.example.com/avatars/u/1",
                          },
                          headRefName: "feat/proxy",
                          baseRefName: "main",
                          state: "OPEN",
                          isDraft: false,
                          mergeable: "MERGEABLE",
                          reviewDecision: null,
                          latestOpinionatedReviews: { nodes: [] },
                          latestReviews: { nodes: [] },
                          createdAt: "2026-07-01T00:00:00Z",
                          updatedAt: "2026-07-03T00:00:00Z",
                          mergedAt: null,
                          repository: { nameWithOwner: "acme/web" },
                          reviewRequests: { nodes: [] },
                          labels: { nodes: [] },
                          commits: { nodes: [] },
                        },
                      ],
                    },
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const hostLayer = TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {}),
          process: { run },
        });
        const httpLayer = Layer.succeed(HttpClient.HttpClient, httpClient);
        const envLayer = Layer.mergeAll(
          hostLayer,
          httpLayer,
          FeatureFlags.layerTest(),
          FileSystem.layerNoop({}),
        );
        const baseLayer = GitHubPullRequestApi.layer.pipe(
          Layer.provideMerge(GitHubAppAccess.layer),
          Layer.provideMerge(GitHubRest.layerWithDependencies),
          Layer.provideMerge(envLayer),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(NodeCrypto.layer),
        );

        const result = yield* Effect.gen(function* () {
          const rest = yield* GitHubRest.GitHubRest;
          const prApi = yield* GitHubPullRequestApi.GitHubPullRequestApi;
          const discovery = yield* GitHubSourceControlProvider.makeDiscovery;
          const sourceControl = yield* GitHubSourceControlProvider.make;

          const refinedFromProxy = yield* discovery.refineUnknownRemote!({
            cwd: "/w",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("unknown"),
                name: "ghes-proxy.example.com",
                baseUrl: "https://ghes-proxy.example.com",
              },
              remoteName: "origin",
              remoteUrl: "https://ghes-proxy.example.com/acme/web.git",
            },
          });
          const refinedFromWeb = yield* discovery.refineUnknownRemote!({
            cwd: "/w",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("unknown"),
                name: "ghes.example.com",
                baseUrl: "https://ghes.example.com",
              },
              remoteName: "origin",
              remoteUrl: "https://ghes.example.com/acme/web.git",
            },
          });
          const webHost = yield* sourceControl.resolveRemoteWebHost!({
            cwd: "/w",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("github"),
                name: "GitHub Self-Hosted",
                baseUrl: "https://ghes-proxy.example.com",
              },
              remoteName: "origin",
              remoteUrl: "https://ghes-proxy.example.com/acme/web.git",
            },
            resolveContext: () => Effect.succeed(null),
          });
          const user = yield* rest.rest({
            host: "ghes.example.com",
            operation: "getViewer",
            path: "user",
          });
          const searched = yield* prApi.searchPullRequests({
            cwd: "/w",
            host: "ghes.example.com",
            repositories: ["acme/web"],
            state: "open",
            involvement: "all",
            viewer: "octocat",
            limit: 10,
          });
          return { refinedFromProxy, refinedFromWeb, webHost, userStatus: user.status, searched };
        }).pipe(Effect.provide(baseLayer));

        assert.strictEqual(result.refinedFromProxy?.kind, "github");
        assert.strictEqual(result.refinedFromProxy?.baseUrl, "https://ghes.example.com");
        assert.strictEqual(result.refinedFromWeb?.kind, "github");
        assert.strictEqual(result.refinedFromWeb?.baseUrl, "https://ghes.example.com");
        assert.strictEqual(result.webHost, "ghes.example.com");
        assert.strictEqual(result.userStatus, 200);
        assert.deepStrictEqual(
          result.searched.items.map((item) => item.number),
          [4],
        );
        assert.isTrue(ghCalls.every((args) => args.includes("ghes-proxy.example.com")));
        // The server version and its GraphQL schema are read before the search.
        expect(httpUrls).toEqual([
          "https://ghes-proxy.example.com/api/v3/user",
          "https://ghes-proxy.example.com/api/v3/meta",
          "https://ghes-proxy.example.com/api/graphql",
          "https://ghes-proxy.example.com/api/graphql",
        ]);
      }),
  );

  it.effect(
    "disambiguates multiple insteadOf hosts targeting one proxy via the proxy viewer html_url",
    () =>
      Effect.gen(function* () {
        const httpUrls: Array<string> = [];
        const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
          Effect.sync(() => {
            if (input.command === "git" && input.args.includes("--get-regexp")) {
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout:
                  "url.https://ghes-proxy.example.com/.insteadof https://ghes.example.com/\n" +
                  "url.https://ghes-proxy.example.com/.insteadof https://stale.example.com/\n",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }
            if (input.command === "gh") {
              const host = input.args[input.args.indexOf("--hostname") + 1];
              return {
                exitCode: ChildProcessSpawner.ExitCode(host === "ghes-proxy.example.com" ? 0 : 1),
                stdout: host === "ghes-proxy.example.com" ? "proxy-token\n" : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          });

        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            httpUrls.push(request.url);
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  login: "octocat",
                  html_url: "https://ghes.example.com/octocat",
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const hostLayer = TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {}),
          process: { run },
        });
        const envLayer = Layer.mergeAll(
          hostLayer,
          Layer.succeed(HttpClient.HttpClient, httpClient),
          FeatureFlags.layerTest(),
          FileSystem.layerNoop({}),
        );
        const baseLayer = GitHubRest.layerWithDependencies.pipe(
          Layer.provideMerge(envLayer),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(NodeCrypto.layer),
        );

        const result = yield* Effect.gen(function* () {
          const discovery = yield* GitHubSourceControlProvider.makeDiscovery;
          const sourceControl = yield* GitHubSourceControlProvider.make;

          const refined = yield* discovery.refineUnknownRemote!({
            cwd: "/w",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("unknown"),
                name: "ghes-proxy.example.com",
                baseUrl: "https://ghes-proxy.example.com",
              },
              remoteName: "origin",
              remoteUrl: "https://ghes-proxy.example.com/acme/web.git",
            },
          });
          const webHost = yield* sourceControl.resolveRemoteWebHost!({
            cwd: "/w",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("github"),
                name: "GitHub Self-Hosted",
                baseUrl: "https://ghes-proxy.example.com",
              },
              remoteName: "origin",
              remoteUrl: "https://ghes-proxy.example.com/acme/web.git",
            },
            resolveContext: () => Effect.succeed(null),
          });
          return { refined, webHost };
        }).pipe(Effect.provide(baseLayer));

        assert.strictEqual(result.refined?.kind, "github");
        assert.strictEqual(result.refined?.baseUrl, "https://ghes.example.com");
        assert.strictEqual(result.webHost, "ghes.example.com");
        expect(httpUrls).toEqual(["https://ghes-proxy.example.com/api/v3/user"]);
      }),
  );

  it.live(
    "isolates concurrent GraphQL summary batches across canonical hosts that share a proxy",
    () =>
      Effect.gen(function* () {
        const urls: Array<string> = [];
        const summaryAuth: Array<string | undefined> = [];
        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const auth = request.headers.authorization;
            urls.push(request.url);
            if (
              request.body._tag === "Uint8Array" &&
              new TextDecoder().decode(request.body.body).includes("query PullRequestSummary(")
            ) {
              summaryAuth.push(auth);
            }
            const title = auth === "Bearer token-a" ? "From A" : "From B";
            const number = auth === "Bearer token-a" ? 1 : 2;
            const host = auth === "Bearer token-a" ? "ghes-a.example.com" : "ghes-b.example.com";
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  data: {
                    _0_repository: {
                      pullRequest: {
                        number,
                        title,
                        url: `https://${host}/acme/web/pull/${number}`,
                        author: {
                          __typename: "User",
                          login: "octocat",
                          name: "Octo",
                          avatarUrl: `https://${host}/avatars/u/1`,
                        },
                        headRefName: "feat",
                        headRefOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                        baseRefName: "main",
                        state: "OPEN",
                        isDraft: false,
                        mergeable: "MERGEABLE",
                        mergeStateStatus: "CLEAN",
                        reviewDecision: null,
                        latestOpinionatedReviews: { nodes: [] },
                        latestReviews: { nodes: [] },
                        createdAt: "2026-07-01T00:00:00Z",
                        updatedAt: "2026-07-03T00:00:00Z",
                        mergedAt: null,
                        closedAt: null,
                        additions: 1,
                        deletions: 0,
                        changedFiles: 1,
                        autoMergeRequest: null,
                        mergeQueueEntry: null,
                        reviewRequests: { nodes: [] },
                        labels: { nodes: [] },
                        commits: { nodes: [] },
                      },
                    },
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }),
        );

        const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          sourceControlHosts: {
            github: {
              apiHosts: {
                "ghes-a.example.com": "shared-proxy.example.com",
                "ghes-b.example.com": "shared-proxy.example.com",
              },
              tokens: {
                "ghes-a.example.com": "token-a",
                "ghes-b.example.com": "token-b",
              },
            },
          },
        });
        const hostLayer = TestSourceControlHost.layer({
          settings,
          process: {
            run: () => Effect.succeed(TestSourceControlHost.processOutput("")),
          },
        });
        const fullLayer = GitHubPullRequestApi.layer.pipe(
          Layer.provideMerge(GitHubAppAccess.layer),
          Layer.provideMerge(GitHubRest.layerWithDependencies),
          Layer.provide(hostLayer),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(FeatureFlags.layerTest()),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(FileSystem.layerNoop({})),
        );

        const [summaryA, summaryB] = yield* Effect.gen(function* () {
          const prApi = yield* GitHubPullRequestApi.GitHubPullRequestApi;
          return yield* Effect.all(
            [
              prApi.getPullRequestSummary({
                cwd: "/w",
                host: "ghes-a.example.com",
                repository: "acme/web",
                number: 1,
              }),
              prApi.getPullRequestSummary({
                cwd: "/w",
                host: "ghes-b.example.com",
                repository: "acme/web",
                number: 2,
              }),
            ],
            { concurrency: "unbounded" },
          );
        }).pipe(Effect.provide(fullLayer));

        assert.strictEqual(summaryA.title, "From A");
        assert.strictEqual(summaryB.title, "From B");
        expect(summaryAuth.toSorted()).toEqual(["Bearer token-a", "Bearer token-b"]);
        expect(new Set(urls)).toEqual(
          new Set([
            "https://shared-proxy.example.com/api/v3/meta",
            "https://shared-proxy.example.com/api/graphql",
          ]),
        );
      }),
  );

  it.effect(
    "refuses a pinned credential after apiHosts switches proxies and never sends the old token to the new proxy",
    () =>
      Effect.gen(function* () {
        let currentProxy = "old-proxy.example.com";
        const sentTo: Array<string> = [];
        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            sentTo.push(request.url);
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ login: "octocat" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        const currentSettings = () =>
          applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                apiHosts: { "ghes.example.com": currentProxy },
                tokens: { "old-proxy.example.com": "old-proxy-secret" },
              },
            },
          });
        const hostLayer = TestSourceControlHost.layer({
          settings: currentSettings(),
          process: {
            run: () => Effect.succeed(TestSourceControlHost.processOutput("")),
          },
        });
        const dynamicHostLayer = Layer.effect(
          SourceControlHost.SourceControlHost,
          Effect.map(SourceControlHost.SourceControlHost, (base) => ({
            ...base,
            settings: {
              ...base.settings,
              get: Effect.sync(currentSettings),
              getWithSecrets: () => Effect.sync(currentSettings),
            },
          })),
        ).pipe(Layer.provide(hostLayer));

        const fullLayer = GitHubRest.layerWithDependencies.pipe(
          Layer.provide(dynamicHostLayer),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(FeatureFlags.layerTest()),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(FileSystem.layerNoop({})),
        );

        const failure = yield* Effect.gen(function* () {
          const rest = yield* GitHubRest.GitHubRest;
          const held = yield* rest.credential("ghes.example.com");
          assert.strictEqual(held.apiHost, "old-proxy.example.com");
          currentProxy = "new-proxy.example.com";
          return yield* rest
            .rest({ host: "ghes.example.com", operation: "user", path: "user" })
            .pipe(
              Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
                host: "ghes.example.com",
                ...(held.apiHost === undefined ? {} : { apiHost: held.apiHost }),
                token: held.token,
                credentialFingerprint: held.fingerprint,
                ...(held.source === undefined ? {} : { source: held.source }),
              }),
              Effect.flip,
            );
        }).pipe(Effect.provide(fullLayer));

        assert.strictEqual(failure._tag, "GitHubApiAuthenticationError");
        expect(sentTo).toEqual([]);
      }),
  );

  it.effect(
    "invalidates the refused proxy host's cached gh token even if apiHosts changes before 401 settles",
    () =>
      Effect.gen(function* () {
        let currentProxy = "old-proxy.example.com";
        let oldProxyTokenCalls = 0;
        const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
          Effect.sync(() => {
            if (input.command === "gh") {
              const host = input.args[input.args.indexOf("--hostname") + 1];
              if (host === "old-proxy.example.com") {
                oldProxyTokenCalls += 1;
                return TestSourceControlHost.processOutput(`token-${oldProxyTokenCalls}\n`);
              }
            }
            return TestSourceControlHost.processOutput("");
          });
        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            if (
              request.url.startsWith("https://old-proxy.example.com/") &&
              oldProxyTokenCalls === 1
            ) {
              // Route switches mid-flight before settlement runs invalidation.
              currentProxy = "new-proxy.example.com";
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ message: "Bad credentials" }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ login: "octocat" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        const currentSettings = () =>
          applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: { apiHosts: { "ghes.example.com": currentProxy } },
            },
          });
        const hostLayer = TestSourceControlHost.layer({
          settings: currentSettings(),
          process: { run },
        });
        const dynamicHostLayer = Layer.effect(
          SourceControlHost.SourceControlHost,
          Effect.map(SourceControlHost.SourceControlHost, (base) => ({
            ...base,
            settings: {
              ...base.settings,
              get: Effect.sync(currentSettings),
              getWithSecrets: () => Effect.sync(currentSettings),
            },
          })),
        ).pipe(Layer.provide(hostLayer));
        const fullLayer = GitHubRest.layerWithDependencies.pipe(
          Layer.provide(dynamicHostLayer),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(FeatureFlags.layerTest()),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(FileSystem.layerNoop({})),
        );

        yield* Effect.gen(function* () {
          const rest = yield* GitHubRest.GitHubRest;
          const failure = yield* rest
            .rest({ host: "ghes.example.com", operation: "user", path: "user" })
            .pipe(Effect.flip);
          assert.strictEqual(failure._tag, "GitHubApiAuthenticationError");
          currentProxy = "old-proxy.example.com";
          const retried = yield* rest.rest({
            host: "ghes.example.com",
            operation: "user",
            path: "user",
          });
          assert.strictEqual(retried.status, 200);
        }).pipe(Effect.provide(fullLayer));

        assert.strictEqual(oldProxyTokenCalls, 2);
      }),
  );

  it.effect(
    "refines a proxied repository identity with canonical webUrl so client link matching succeeds",
    () =>
      Effect.gen(function* () {
        const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
          Effect.sync(() => {
            if (input.command === "git" && input.args.includes("--get-regexp")) {
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "url.https://ghes-proxy.example.com/.insteadof https://ghes.example.com/\n",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }
            if (input.command === "gh") {
              const host = input.args[input.args.indexOf("--hostname") + 1];
              return {
                exitCode: ChildProcessSpawner.ExitCode(host === "ghes-proxy.example.com" ? 0 : 1),
                stdout: host === "ghes-proxy.example.com" ? "proxy-token\n" : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              };
            }
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          });
        const hostLayer = TestSourceControlHost.layer({ process: { run } });
        const noHttp = HttpClient.make(() => Effect.die("no http"));
        const envLayer = Layer.mergeAll(
          hostLayer,
          Layer.succeed(HttpClient.HttpClient, noHttp),
          FeatureFlags.layerTest(),
          FileSystem.layerNoop({}),
        );
        const baseLayer = GitHubRest.layerWithDependencies.pipe(
          Layer.provideMerge(envLayer),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(NodeCrypto.layer),
        );

        const refined = yield* Effect.gen(function* () {
          const discovery = yield* GitHubSourceControlProvider.makeDiscovery;
          const provider = yield* GitHubSourceControlProvider.make;
          return yield* provider.refineRepositoryIdentity!({
            identity: {
              canonicalKey: "ghes-proxy.example.com/acme/web",
              displayName: "acme/web",
              owner: "acme",
              name: "web",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://ghes-proxy.example.com/acme/web.git",
              },
              rootPath: "/repo",
              provider: SourceControlProviderKind.make("unknown"),
            },
            resolveContext: ({ cwd, context }) =>
              discovery.refineUnknownRemote!({ cwd, context }).pipe(
                Effect.orDie,
                Effect.map((refinedProvider) =>
                  refinedProvider === null ? context : { ...context, provider: refinedProvider },
                ),
              ),
          });
        }).pipe(Effect.provide(baseLayer));

        assert.strictEqual(refined.provider, "github");
        assert.strictEqual(refined.webUrl, "https://ghes.example.com/acme/web");
        assert.strictEqual(
          GitHubClient.definition.changeRequestHost?.(refined),
          "ghes.example.com",
        );
        const ownLink = GitHubClient.definition.parseChangeRequestUrl(
          new URL("https://ghes.example.com/acme/web/pull/4"),
        )!;
        const siblingLink = GitHubClient.definition.parseChangeRequestUrl(
          new URL("https://ghes.example.com/acme/other/pull/9"),
        )!;
        assert.isTrue(GitHubClient.definition.isChangeRequestInRepository(refined, ownLink));
        assert.isTrue(GitHubClient.definition.canReadChangeRequestOnHost(refined, siblingLink));
      }),
  );

  it.effect(
    "reads apiHosts and saved token from one settings snapshot so rotation never sends a new token to an old proxy",
    () =>
      Effect.gen(function* () {
        let settingsReads = 0;
        const sent: Array<{ readonly url: string; readonly auth: string | undefined }> = [];
        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            sent.push({ url: request.url, auth: request.headers.authorization });
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ login: "octocat" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        const settingsForRead = () => {
          settingsReads += 1;
          return settingsReads === 1
            ? applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
                sourceControlHosts: {
                  github: {
                    apiHosts: { "ghes.example.com": "old-proxy.example.com" },
                    tokens: { "ghes.example.com": "old-secret" },
                  },
                },
              })
            : applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
                sourceControlHosts: {
                  github: {
                    apiHosts: { "ghes.example.com": "new-proxy.example.com" },
                    tokens: { "ghes.example.com": "new-secret" },
                  },
                },
              });
        };
        const hostLayer = TestSourceControlHost.layer({
          settings: DEFAULT_SERVER_SETTINGS,
          process: { run: () => Effect.succeed(TestSourceControlHost.processOutput("")) },
        });
        const dynamicHostLayer = Layer.effect(
          SourceControlHost.SourceControlHost,
          Effect.map(SourceControlHost.SourceControlHost, (base) => ({
            ...base,
            settings: {
              ...base.settings,
              get: Effect.sync(settingsForRead),
              getWithSecrets: () => Effect.sync(settingsForRead),
            },
          })),
        ).pipe(Layer.provide(hostLayer));
        const fullLayer = GitHubRest.layerWithDependencies.pipe(
          Layer.provide(dynamicHostLayer),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(FeatureFlags.layerTest()),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(FileSystem.layerNoop({})),
        );

        yield* Effect.gen(function* () {
          const rest = yield* GitHubRest.GitHubRest;
          yield* rest.rest({ host: "ghes.example.com", operation: "user", path: "user" });
          yield* rest.rest({ host: "ghes.example.com", operation: "user", path: "user" });
        }).pipe(Effect.provide(fullLayer));

        expect(sent).toEqual([
          { url: "https://old-proxy.example.com/api/v3/user", auth: "Bearer old-secret" },
          { url: "https://new-proxy.example.com/api/v3/user", auth: "Bearer new-secret" },
        ]);
      }),
  );

  it.effect(
    "invalidates the refused account's cached gh token even if Settings switch accounts before 401 settles",
    () =>
      Effect.gen(function* () {
        let selectedAccount = "alice";
        let aliceCalls = 0;
        const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
          Effect.sync(() => {
            if (input.command === "gh") {
              const user = input.args[input.args.indexOf("--user") + 1];
              if (user === "alice") {
                aliceCalls += 1;
                return TestSourceControlHost.processOutput(`alice-token-${aliceCalls}\n`);
              }
              return TestSourceControlHost.processOutput("bob-token\n");
            }
            return TestSourceControlHost.processOutput("");
          });
        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            if (request.headers.authorization === "Bearer alice-token-1") {
              selectedAccount = "bob";
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ message: "Bad credentials" }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ login: "alice" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        const currentSettings = () =>
          applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                apiHosts: { "ghes.example.com": "ghes-proxy.example.com" },
                hosts: { "ghes-proxy.example.com": { enabled: true, account: selectedAccount } },
              },
            },
          });
        const hostLayer = TestSourceControlHost.layer({
          settings: currentSettings(),
          process: { run },
        });
        const dynamicHostLayer = Layer.effect(
          SourceControlHost.SourceControlHost,
          Effect.map(SourceControlHost.SourceControlHost, (base) => ({
            ...base,
            settings: {
              ...base.settings,
              get: Effect.sync(currentSettings),
              getWithSecrets: () => Effect.sync(currentSettings),
            },
          })),
        ).pipe(Layer.provide(hostLayer));
        const fullLayer = GitHubRest.layerWithDependencies.pipe(
          Layer.provide(dynamicHostLayer),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(FeatureFlags.layerTest()),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(FileSystem.layerNoop({})),
        );

        yield* Effect.gen(function* () {
          const rest = yield* GitHubRest.GitHubRest;
          const failure = yield* rest
            .rest({ host: "ghes.example.com", operation: "user", path: "user" })
            .pipe(Effect.flip);
          assert.strictEqual(failure._tag, "GitHubApiAuthenticationError");
          selectedAccount = "alice";
          const retried = yield* rest.rest({
            host: "ghes.example.com",
            operation: "user",
            path: "user",
          });
          assert.strictEqual(retried.status, 200);
        }).pipe(Effect.provide(fullLayer));

        assert.strictEqual(aliceCalls, 2);
      }),
  );

  it.effect.each(["alice", "signed-out"])(
    "refreshes a pinned proxy credential after a 401 when the selected gh login is %s",
    (selectedAccount) =>
      Effect.gen(function* () {
        let aliceCalls = 0;
        const sentAuth: Array<string | undefined> = [];
        const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
          Effect.sync(() => {
            if (input.command === "gh") {
              if (input.args[0] === "config") return TestSourceControlHost.processOutput("alice\n");
              const named = input.args.indexOf("--user");
              // Without --user, gh answers with its active login, alice.
              if (named === -1 || input.args[named + 1] === "alice") {
                aliceCalls += 1;
                return TestSourceControlHost.processOutput(`alice-token-${aliceCalls}\n`);
              }
            }
            return TestSourceControlHost.processOutput("");
          });
        const httpClient = HttpClient.make((request) =>
          Effect.sync(() => {
            sentAuth.push(request.headers.authorization);
            if (request.headers.authorization === "Bearer alice-token-1") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ message: "Bad credentials" }), {
                  status: 401,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ login: "alice" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }),
        );
        const hostLayer = TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                apiHosts: { "ghes.example.com": "ghes-proxy.example.com" },
                hosts: { "ghes-proxy.example.com": { enabled: true, account: selectedAccount } },
              },
            },
          }),
          process: { run },
        });
        const fullLayer = GitHubRest.layerWithDependencies.pipe(
          Layer.provide(hostLayer),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
          Layer.provide(SourceControlRateLimit.layer),
          Layer.provide(FeatureFlags.layerTest()),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(FileSystem.layerNoop({})),
        );

        yield* Effect.gen(function* () {
          const rest = yield* GitHubRest.GitHubRest;
          const firstHeld = yield* rest.credential("ghes.example.com");
          assert.strictEqual(firstHeld.account, "alice");
          const failure = yield* rest
            .rest({ host: "ghes.example.com", operation: "user", path: "user" })
            .pipe(
              Effect.provideService(
                GitHubRequestPolicy.PinnedGitHubCredential,
                GitHubRequestPolicy.pinCredential("ghes.example.com", firstHeld),
              ),
              Effect.flip,
            );
          assert.strictEqual(failure._tag, "GitHubApiAuthenticationError");

          const secondHeld = yield* rest.credential("ghes.example.com");
          const retried = yield* rest
            .rest({ host: "ghes.example.com", operation: "user", path: "user" })
            .pipe(
              Effect.provideService(
                GitHubRequestPolicy.PinnedGitHubCredential,
                GitHubRequestPolicy.pinCredential("ghes.example.com", secondHeld),
              ),
            );
          assert.strictEqual(retried.status, 200);
        }).pipe(Effect.provide(fullLayer));

        assert.strictEqual(aliceCalls, 2);
        expect(sentAuth).toEqual(["Bearer alice-token-1", "Bearer alice-token-2"]);
      }),
  );
});
