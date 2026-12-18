// The real pull request service over one fake host, for tests of the engine's pull request reads.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type OrchestrationProjectShell,
  ProjectId,
  type PullRequestState,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { FactoryPullRequests } from "./FactoryEngine.ts";
import * as FactoryEngineLive from "./FactoryEngineLive.ts";

const PROJECT = ProjectId.make("project:web");

const project: OrchestrationProjectShell = {
  id: PROJECT,
  title: "web",
  workspaceRoot: "/work/web",
  repositoryIdentity: {
    canonicalKey: "github.com/acme/web",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/web.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "acme/web",
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-01T00:00:00Z",
};

/**
 * The engine's pull request reads through the real pull request service, over a host whose pull
 * requests in \`acme/web\` change state on demand.
 */
export const makeHost = Effect.gen(function* () {
  const host = {
    state: "open" as PullRequestState,
    reads: [] as Array<string>,
  };
  const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
    getChangeRequest: (input) =>
      Effect.sync(() => {
        host.reads.push(`${input.repository}#${input.number}`);
        return {
          number: input.number,
          title: "Add the export",
          url: `https://github.com/${input.repository}/pull/${input.number}`,
          author: { login: "worker", name: null, avatarUrl: null },
          headBranch: "factory/export",
          baseBranch: "main",
          state: host.state,
          isDraft: false,
          mergeability: "mergeable" as const,
          additions: 3,
          deletions: 1,
          createdAt: "2026-07-01T00:00:00Z",
          updatedAt: "2026-07-01T00:00:00Z",
          reviewRequestLogins: [],
          labels: [],
          headSha: "1111111",
          body: "",
          changedFiles: 1,
          mergedAt: host.state === "merged" ? "2026-07-01T01:00:00Z" : null,
          mergeCommitSha: host.state === "merged" ? "abcdef1234" : null,
          closedAt: host.state === "open" ? null : "2026-07-01T01:00:00Z",
          reviewers: [],
          checks: [{ name: "build", status: "success" as const, description: null, url: null }],
          mergeCapabilities: { merge: true, squash: true, rebase: true },
          viewerPermissions: {
            actions: ["merge"] as const,
            comment: true,
            resolve: true,
            verdicts: ["comment"] as const,
            requestReviewers: false,
          },
        };
      }),
  });
  const context = yield* Layer.build(
    Layer.mergeAll(
      NodeCrypto.layer,
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
      Layer.succeed(
        PullRequestProviderRegistry.PullRequestProviderRegistry,
        PullRequestProviderRegistry.fromProviders([provider]),
      ),
      Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
        resolveLink: () => Effect.undefined,
        resolveHandle: () => Effect.die("Unexpected provider refinement"),
        get: () => Effect.succeed({} as SourceControlProvider["Service"]),
      }),
      Layer.mock(ProjectService.ProjectService)({
        listShells: () => Effect.succeed([project]),
        getShell: (projectId) =>
          Effect.succeed(Option.fromNullishOr(projectId === PROJECT ? project : undefined)),
        topologyRevision: Effect.succeed(0),
      }),
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
        resolve: () => Effect.succeed(null),
      }),
      SourceControlRateLimit.layer,
      PullRequestFilesViewed.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      Layer.effect(PullRequestReadCache.PullRequestReadCache, PullRequestReadCache.make).pipe(
        Layer.provide(KeyValueStore.layerMemory),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
  const service = yield* Effect.provideContext(PullRequestService.make, context);
  const status = (url: string) =>
    Effect.gen(function* () {
      const pullRequests = yield* FactoryPullRequests;
      return yield* pullRequests.status({ projectId: PROJECT, url });
    }).pipe(
      Effect.provide(FactoryEngineLive.layerPullRequests),
      Effect.provideService(PullRequestService.PullRequestService, service),
    );
  return { host, status };
});
