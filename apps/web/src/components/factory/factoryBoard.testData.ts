import type { FactoryView } from "@t3tools/client-runtime/state/factory";
import {
  type FactoryAsk,
  FactoryAskId,
  type FactoryProject,
  FactoryProjectId,
  type FactoryTask,
  FactoryTaskId,
  type FrictionReport,
  FrictionReportId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";

const AT = "2026-12-18T20:00:00.000Z";

export const TARGET_PROJECT_ID = ProjectId.make("project:shop");

export const factoryProject = (
  id: string,
  state: FactoryProject["state"],
  patch: Partial<FactoryProject> = {},
): FactoryProject => ({
  id: FactoryProjectId.make(id),
  title: id,
  document: { kind: "url", location: `https://docs.example.com/${id}` },
  projectId: TARGET_PROJECT_ID,
  state,
  mergeMode: "full_send",
  leadThreadId: ThreadId.make(`thread:${id}-lead`),
  splitApprovedAt: state === "splitting" || state === "awaiting_split_approval" ? null : AT,
  createdAt: AT,
  updatedAt: AT,
  ...patch,
});

export const model = (id: string) => ({
  instanceId: ProviderInstanceId.make("gateway"),
  model: id,
});

export const factoryTask = (
  projectId: string,
  key: string,
  state: FactoryTask["state"],
  patch: Partial<FactoryTask> = {},
): FactoryTask => ({
  id: FactoryTaskId.make(`${projectId}:${key}`),
  projectId: FactoryProjectId.make(projectId),
  key,
  ordinal: 0,
  title: key,
  kind: "feature",
  complexity: "normal",
  brief: `Do ${key}.`,
  dependsOn: [],
  state,
  resumeState: null,
  modelRoute: model("deepseek-v4-flash"),
  workerThreadId: null,
  reviewerThreadId: null,
  reviewerModel: null,
  result: null,
  attempts: 0,
  rejections: 0,
  lastProgress: null,
  stateReason: null,
  stateChangedAt: AT,
  createdAt: AT,
  updatedAt: AT,
  ...patch,
});

export const pullRequestResult = (number: number) => ({
  kind: "pull_request" as const,
  pullRequestUrl: `https://github.com/example/shop/pull/${number}`,
  headSha: "0123456789abcdef",
  summary: "Done.",
});

export const factoryAsk = (
  id: string,
  projectId: string,
  patch: Partial<FactoryAsk> = {},
): FactoryAsk => ({
  id: FactoryAskId.make(id),
  projectId: FactoryProjectId.make(projectId),
  taskId: null,
  addressedTo: "user",
  kind: "split_approval",
  title: `Approve the split of ${projectId}`,
  body: "",
  options: [],
  recommended: null,
  askedBy: { role: "server", threadId: null },
  status: "open",
  answer: null,
  createdAt: AT,
  updatedAt: AT,
  ...patch,
});

export const frictionReport = (
  id: string,
  description: string,
  reportedAt: string,
  patch: Partial<FrictionReport> = {},
): FrictionReport => ({
  id: FrictionReportId.make(id),
  threadId: null,
  factoryProjectId: null,
  factoryTaskId: null,
  model: null,
  category: null,
  description,
  reportedAt,
  ...patch,
});

export const factoryView = (parts: {
  readonly projects?: ReadonlyArray<FactoryProject>;
  readonly tasks?: ReadonlyArray<FactoryTask>;
  readonly asks?: ReadonlyArray<FactoryAsk>;
  readonly friction?: ReadonlyArray<FrictionReport>;
}): FactoryView => ({
  loaded: true,
  asOf: AT,
  projects: new Map((parts.projects ?? []).map((project) => [project.id, project])),
  tasks: new Map((parts.tasks ?? []).map((task) => [task.id, task])),
  asks: new Map((parts.asks ?? []).map((ask) => [ask.id, ask])),
  friction: parts.friction ?? [],
});
