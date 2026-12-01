import * as Effect from "effect/Effect";

import * as CommandWatchService from "../../../commandWatches/CommandWatchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CommandWatchesToolkit } from "./tools.ts";

const activeOf = (watches: ReadonlyArray<CommandWatchService.CommandWatch>) =>
  watches.map(({ label, command, everyMs, endsAt, lastError }) => ({
    label,
    command,
    everyMs,
    endsAt,
    lastError,
  }));

const make = Effect.gen(function* () {
  const watches = yield* CommandWatchService.CommandWatchService;

  const callingThread = (operation: string) =>
    McpInvocationContext.requireMcpCapability("orchestration").pipe(
      Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, operation)),
      Effect.map((scope) => scope.thread.threadId),
    );

  // A watch always belongs to the calling thread, so there is no other thread to check.
  const writesOwnThread = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
    McpToolAccess.writesThreads((_params: P) => [], handle);

  return {
    watch_command: writesOwnThread((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread("watch_command");
        const result = yield* watches.watch({ threadId, ...input });
        return {
          label: result.watch.label,
          replaced: result.replaced,
          endsAt: result.watch.endsAt,
          active: activeOf(yield* watches.list(threadId)),
        };
      }),
    ),
    unwatch_command: writesOwnThread((input) =>
      Effect.gen(function* () {
        const threadId = yield* callingThread("unwatch_command");
        const result = yield* watches.unwatch({ threadId, label: input.label });
        return { stopped: result.stopped, active: activeOf(yield* watches.list(threadId)) };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof CommandWatchesToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(CommandWatchesToolkit, make);
