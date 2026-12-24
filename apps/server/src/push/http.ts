import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import type * as DocumentText from "../provider/DocumentText.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DirectPush from "./DirectPush.ts";
import { DirectPushQuickReplySource } from "./quickReplies.ts";

// A command the orchestrator turned down because the thread changed under it: the tap is stale.
const STALE_DISPATCH_ERRORS: ReadonlySet<string> = new Set([
  "OrchestratorCommandRejectedError",
  "OrchestratorCommandPreviouslyRejectedError",
]);

// Alerts carry thread titles and status, which any client that can read orchestration already sees.
export const pushHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "push",
  Effect.fnUntraced(function* (handlers) {
    const push = yield* DirectPush.DirectPush;
    const quickReplies = yield* DirectPushQuickReplySource;
    // What the WebSocket's message intake reads, so a tapped reply runs exactly like a typed one.
    const intakeContext = yield* Effect.context<
      | ThreadManagementService.ThreadManagementService
      | ThreadLaunchService.ThreadLaunchService
      | FileSystem.FileSystem
      | ServerConfig.ServerConfig
      | ServerSettings.ServerSettingsService
      | DocumentText.DocumentText
    >();
    const guard = Effect.fnUntraced(function* (endpoint: string) {
      yield* annotateEnvironmentRequest(endpoint);
      yield* requireEnvironmentScope(AuthOrchestrationReadScope);
    });
    return handlers
      .handle(
        "registerDevice",
        Effect.fn("environment.push.registerDevice")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* push
            .registerDevice(args.payload)
            .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
        }),
      )
      .handle(
        "unregisterDevice",
        Effect.fn("environment.push.unregisterDevice")(function* (args) {
          yield* guard(args.endpoint.name);
          yield* push
            .unregisterDevice(args.payload.deviceId)
            .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
        }),
      )
      .handle(
        "registerLiveActivity",
        Effect.fn("environment.push.registerLiveActivity")(function* (args) {
          yield* guard(args.endpoint.name);
          return yield* push
            .registerLiveActivity(args.payload)
            .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
        }),
      )
      .handle(
        "agentActivity",
        Effect.fn("environment.push.agentActivity")(function* (args) {
          yield* guard(args.endpoint.name);
          return { aggregate: yield* push.agentActivity };
        }),
      )
      .handle(
        "quickReply",
        Effect.fn("environment.push.quickReply")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.name);
          // A reply sends a message or answers a question, as the app's own send does.
          const session = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* Effect.annotateCurrentSpan({
            "orchestration_v2.thread_id": args.payload.threadId,
            "push.quick_reply.kind": args.payload.action.kind,
          });
          const command = yield* quickReplies
            .commandFor(args.payload)
            .pipe(Effect.catch((error) => failEnvironmentInternal("internal_error", error)));
          if (command === null) return { outcome: "stale" as const };
          return yield* ThreadMessageIntake.dispatchCommand(
            ThreadManagementService.withCreationProvenance(command, {
              createdBy: "user",
              creationSource: "mobile",
            }),
            { managesProviders: session.scopes.has(AuthProvidersManageScope) },
          ).pipe(
            Effect.provide(intakeContext),
            Effect.as({ outcome: "sent" as const }),
            Effect.catch((error) =>
              STALE_DISPATCH_ERRORS.has(error._tag)
                ? Effect.succeed({ outcome: "stale" as const })
                : failEnvironmentInternal("internal_error", error),
            ),
          );
        }),
      );
  }),
);
