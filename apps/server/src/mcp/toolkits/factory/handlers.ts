import {
  type FactoryAsk,
  FactoryError,
  type FactoryTask,
  type FactoryTaskSummary,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Factory from "../../../factory/Factory.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FactoryToolkit } from "./tools.ts";

const toFailure = (error: FactoryError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "storage"
        ? "orchestration_error"
        : error.reason === "not_your_role" || error.reason === "disabled"
          ? "capability_denied"
          : "invalid_request",
    message: error.message,
  });

/** Runs a factory call as the calling thread; the service checks its role. */
const asCaller = Effect.fn("FactoryTools.asCaller")(function* <A, R>(
  call: (
    factory: Factory.Factory["Service"],
    caller: Factory.FactoryCaller,
  ) => Effect.Effect<A, FactoryError, R>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = yield* McpInvocationContext.requireThreadScope(scope, "This factory tool");
  const factory = yield* Factory.Factory;
  return yield* call(factory, { threadId: thread.thread.threadId }).pipe(
    Effect.mapError(toFailure),
  );
});

const summary = (task: FactoryTask): FactoryTaskSummary => ({
  id: task.id,
  key: task.key,
  title: task.title,
  kind: task.kind,
  state: task.state,
  modelRoute: task.modelRoute?.model ?? null,
  stateReason: task.stateReason,
});

const taskResult = Effect.map((task: FactoryTask) => ({ task: summary(task) }));

const askResult = Effect.map((ask: FactoryAsk) => ({
  askId: ask.id,
  addressedTo: ask.addressedTo,
  status: ask.status,
}));

export const layer = McpToolAccess.toLayer(FactoryToolkit, {
  factory_propose_tasks: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.proposeTasks(caller, input)),
  ),
  factory_answer: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.leadAnswer(caller, input)).pipe(askResult),
  ),
  factory_escalate: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.escalate(caller, input)).pipe(askResult),
  ),
  factory_set_task_state: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.leadSetTaskState(caller, input)).pipe(taskResult),
  ),
  factory_progress: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.postProgress(caller, input)).pipe(taskResult),
  ),
  factory_ask: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.askLead(caller, input)).pipe(askResult),
  ),
  factory_submit: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.submitResult(caller, input)).pipe(taskResult),
  ),
  factory_verdict: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) => factory.recordVerdict(caller, input)).pipe(
      Effect.map(({ task }) => ({ task: summary(task) })),
    ),
  ),
  factory_status: McpToolAccess.readsAsCaller((input) =>
    asCaller((factory, caller) => factory.status(caller, input)),
  ),
  report_friction: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const shell = yield* threads
          .getThreadShell(caller.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        return yield* factory.reportFriction({
          threadId: caller.threadId,
          model: shell?.modelSelection.model ?? null,
          input,
        });
      }),
    ).pipe(Effect.map((report) => ({ id: report.id }))),
  ),
  factory_start_project: McpToolAccess.actsAsCaller((input) =>
    asCaller((factory, caller) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const shell = yield* threads
          .getThreadShell(caller.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell === null) {
          return yield* new FactoryError({
            reason: "invalid_request",
            detail: "This thread's project could not be read.",
          });
        }
        return yield* factory.createProject({
          document: input.document,
          projectId: shell.projectId,
          ...(input.title === undefined ? {} : { title: input.title }),
        });
      }),
    ).pipe(
      Effect.map((project) => ({ id: project.id, title: project.title, state: project.state })),
    ),
  ),
  list_friction_reports: McpToolAccess.readsAsCaller((input) =>
    asCaller((factory) => factory.listFriction(input)),
  ),
});
