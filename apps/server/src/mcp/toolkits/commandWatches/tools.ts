import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as CommandWatchService from "../../../commandWatches/CommandWatchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

// ThreadManagementService backs the caller checks every thread-writing tool runs first.
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  CommandWatchService.CommandWatchService,
];

const ActiveWatch = Schema.Struct({
  label: Schema.String,
  command: Schema.String,
  everyMs: Schema.Number,
  endsAt: Schema.String,
  lastError: Schema.NullOr(Schema.String),
});

const WatchCommandResult = Schema.Struct({
  label: Schema.String,
  replaced: Schema.Boolean,
  endsAt: Schema.String,
  active: Schema.Array(ActiveWatch),
});

const UnwatchCommandResult = Schema.Struct({
  stopped: Schema.Array(Schema.String),
  active: Schema.Array(ActiveWatch),
});

const CommandWatchToolError = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  CommandWatchService.CommandWatchFailedError,
  CommandWatchService.CommandWatchRejectedError,
]);

const WatchCommandTool = Tool.make("watch_command", {
  description:
    "Rerun a shell command on a timer after your turn ends. T3 wakes this thread when stdout is non-empty and differs from the last wake (e.g. new Slack replies), or once after 3 failed checks in a row. Runs in this thread's directory, 30 s timeout. Same label replaces. Full-access threads only.",
  parameters: Schema.Struct({
    label: Schema.String.annotate({ description: "Short name shown in wakes." }),
    command: Schema.String.annotate({ description: "Prints nothing when there's no news." }),
    everyMs: Schema.optional(Schema.Int.annotate({ description: "Default 60000, min 30000." })),
    endsAfterMs: Schema.optional(
      Schema.Int.annotate({ description: "Default 86400000 (24 h), max 7 days." }),
    ),
  }),
  success: WatchCommandResult,
  failure: CommandWatchToolError,
  dependencies,
})
  .annotate(Tool.Title, "Watch a command")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const UnwatchCommandTool = Tool.make("unwatch_command", {
  description: "Stop this thread's command watch by label, or all of them without one.",
  parameters: Schema.Struct({ label: Schema.optional(Schema.String) }),
  success: UnwatchCommandResult,
  failure: CommandWatchToolError,
  dependencies,
})
  .annotate(Tool.Title, "Stop watching a command")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const CommandWatchesToolkit = Toolkit.make(WatchCommandTool, UnwatchCommandTool);
