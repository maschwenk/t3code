import {
  FactoryAskToolResult,
  FactoryEscalateInput,
  FactoryLeadAnswerInput,
  FactoryProgressInput,
  FactoryProposeTasksInput,
  FactoryProposeTasksResult,
  FactorySetTaskStateToolInput,
  FactoryStartProjectToolInput,
  FactoryStartProjectToolResult,
  FactoryStatusInput,
  FactoryStatusResult,
  FactorySubmitInput,
  FactoryTaskToolResult,
  FactoryVerdictInput,
  FactoryWorkerAskInput,
  FrictionListInput,
  FrictionListResult,
  OrchestratorMcpFailure,
  ReportFrictionInput,
  ReportFrictionResult,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as Factory from "../../../factory/Factory.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    Factory.Factory,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

export const FactoryToolkit = Toolkit.make(
  Tool.make("factory_propose_tasks", {
    ...shared,
    description:
      "Lead: save your split of the design document as tasks and ask the user to approve it, with a `summary` (scope, what is left out, risks). Each task: short unique `key`, `kind`, `complexity` (`complex` routes to the stronger worker), a self-contained `brief`, optional `dependsOn` keys. While the project runs, adds tasks straight to the queue; each needs a `reason`.",
    parameters: FactoryProposeTasksInput,
    success: FactoryProposeTasksResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryLeadsOnly),
  Tool.make("factory_answer", {
    ...shared,
    description: "Lead: answer a worker's open question (`askId`). The worker gets your answer.",
    parameters: FactoryLeadAnswerInput,
    success: FactoryAskToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryLeadsOnly),
  Tool.make("factory_escalate", {
    ...shared,
    description:
      "Lead: ask the user only what you cannot settle. `decision` with 2-4 `options`, or `approval` for an action only the user may approve (name the exact target in `body`). Pass `askId` to hand over a worker's question.",
    parameters: FactoryEscalateInput,
    success: FactoryAskToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryLeadsOnly),
  Tool.make("factory_set_task_state", {
    ...shared,
    description:
      "Lead: move a task. `working` sends approved or merging work back to its worker with `note` (red checks, conflict, failed merge); `in_review`/`proving` retry an inconclusive review or proof; `failed` gives up; `queued` reopens with `note`. The factory moves merges itself.",
    parameters: FactorySetTaskStateToolInput,
    success: FactoryTaskToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryLeadsOnly),
  Tool.make("factory_progress", {
    ...shared,
    description: "Worker: one line on where your task stands.",
    parameters: FactoryProgressInput,
    success: FactoryTaskToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryWorkersOnly),
  Tool.make("factory_ask", {
    ...shared,
    description:
      "Worker: ask the lead a question you cannot answer from the brief or the code. The answer arrives as a message.",
    parameters: FactoryWorkerAskInput,
    success: FactoryAskToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryWorkersOnly),
  Tool.make("factory_submit", {
    ...shared,
    description:
      "Worker: submit your result once: the draft PR's `pullRequestUrl` and `headSha`, or for an investigation task `reportPath`; `summary` says what changed and what you proved. Review starts when checks pass.",
    parameters: FactorySubmitInput,
    success: FactoryTaskToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryWorkersOnly),
  Tool.make("factory_verdict", {
    ...shared,
    description:
      "Reviewer: record your verdict on the task you check: `approve`, `changes_requested`, or `inconclusive` if you could not verify it. `reasons` are what the worker or lead acts on.",
    parameters: FactoryVerdictInput,
    success: FactoryTaskToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryReviewersOnly),
  Tool.make("factory_status", {
    ...shared,
    description:
      "Read your factory project: its tasks, open questions, and your task (or `taskId`) with attempts and verdicts.",
    parameters: FactoryStatusInput,
    success: FactoryStatusResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.factoryThreadsOnly),
  Tool.make("report_friction", {
    ...shared,
    description:
      "Note in one or two sentences something that slowed you down: a confusing tool or instruction, missing access, a long wait. Doesn't interrupt anyone.",
    parameters: ReportFrictionInput,
    success: ReportFrictionResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileFactoryOn),
  Tool.make("factory_start_project", {
    ...shared,
    description:
      "Start an agent factory project from a finished design document (`url` or absolute `file` path) in this thread's project. A lead splits it; the user approves the split before any work starts.",
    parameters: FactoryStartProjectToolInput,
    success: FactoryStartProjectToolResult,
  })
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileFactoryOn),
  Tool.make("list_friction_reports", {
    ...shared,
    description: "List friction reports agents filed since `since` (ISO time), newest first.",
    parameters: FrictionListInput,
    success: FrictionListResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileFactoryOn),
);
