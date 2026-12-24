import {
  type CeoBriefCardJson,
  CeoBriefContent,
  type CeoBriefOption,
  type CeoBriefVerdict,
} from "@t3tools/contracts/ceoMode";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  ProviderTextGeneration,
  ReadOnlyThreadTools,
} from "@t3tools/provider-core/server/textGeneration";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type BriefRequest,
  BriefWriteError,
  BriefWriter,
  clipOptionLabel,
  makeSummaryWriter,
  type WrittenBrief,
} from "./BriefWriter.ts";
import { BRIEF_NOTES_MAX_CHARS, buildBriefPrompt } from "./briefPrompt.ts";

/**
 * How long the agent may take. The card test measured a median of 335 s and a 90th percentile of
 * 418 s at max effort; extra-high effort took about half as long.
 */
export function briefTimeLimit(modelSelection: ModelSelection): Duration.Duration {
  return getModelSelectionStringOptionValue(modelSelection, "effort") === "max"
    ? Duration.minutes(10)
    : Duration.minutes(6);
}

// The provider stops the agent a little after CEO mode gives up on it, so a run out of time is
// always told apart from a failure.
const PROVIDER_STOP_GRACE = Duration.seconds(30);
const SESSION_TTL = Duration.minutes(15);

type WriteCeoBrief = NonNullable<ProviderTextGeneration["writeCeoBrief"]>;

/** Opens the agent's way into this server's thread tools. */
export class BriefThreadTools extends Context.Service<
  BriefThreadTools,
  {
    /** A session that can only read, revoked when the scope closes. */
    readonly open: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadOnlyThreadTools, BriefWriteError, Scope.Scope>;
  }
>()("t3/ceoMode/BriefAgent/BriefThreadTools") {}

/**
 * A read-only MCP client session on this server, the access level whose sessions T3 Code refuses
 * every tool that changes something, such as sending to, settling or snoozing a thread.
 */
export const layerThreadTools = Layer.effect(
  BriefThreadTools,
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const url = McpSessionRegistry.httpMcpEndpoint((yield* HttpServer.HttpServer).address);
    return BriefThreadTools.of({
      open: Effect.fn("BriefThreadTools.open")(function* (threadId) {
        const session = yield* Effect.acquireRelease(
          auth.issueMcpClientSession({
            label: "CTO mode brief writer",
            access: "read-only",
            peerLink: false,
            client: { deviceType: "bot" },
            // Outlasts the longest write; a server that dies mid-write leaves no lasting session.
            ttl: SESSION_TTL,
          }),
          (issued) => auth.revokeSession(issued.sessionId).pipe(Effect.ignore({ log: true })),
        ).pipe(Effect.mapError((cause) => new BriefWriteError({ threadId, cause })));
        return { url, authorization: `Bearer ${session.token}` } satisfies ReadOnlyThreadTools;
      }),
    });
  }),
);

const decodeContent = Schema.decodeUnknownEffect(CeoBriefContent);

const hasText = (text: string | null | undefined): text is string => (text?.trim() ?? "") !== "";

// The writer may leave the field out, and null would say the option does nothing outside the thread.
const OUTSIDE_EFFECT_NOT_STATED =
  "Not stated: the brief writer didn't say what this does outside the thread.";

/**
 * The agent's card with labels cut at a word and `null` fields at their defaults, decoded. An
 * option that messages the agent but leaves out what it does outside the thread says so.
 */
function decodeCard(card: CeoBriefCardJson) {
  const { looseEnds, factsDigest, unverified, ...rest } = card;
  const options = rest.options.map(({ outsideEffect, ...option }) => ({
    ...option,
    label: clipOptionLabel(option.label),
    outsideEffect: hasText(outsideEffect)
      ? outsideEffect
      : outsideEffect !== null && hasText(option.messageToThread)
        ? OUTSIDE_EFFECT_NOT_STATED
        : null,
  }));
  const recommended =
    rest.recommended !== null && rest.recommended < options.length ? rest.recommended : null;
  return decodeContent({
    ...rest,
    options,
    recommended,
    ...(looseEnds == null ? {} : { looseEnds }),
    ...(factsDigest == null ? {} : { factsDigest }),
    ...(unverified == null ? {} : { unverified }),
  });
}

const sendsMessage = (option: CeoBriefOption) => hasText(option.messageToThread);

/** The verdict that picking this option carries out. */
function verdictOf(option: CeoBriefOption, settled: boolean): CeoBriefVerdict {
  if (option.after === "settle") return "settle";
  if (option.after === "snooze") return "snooze";
  if (sendsMessage(option)) return settled ? "unsettle" : "decide";
  // It changes nothing: a settled thread stays settled, an active one active.
  return settled ? "settle" : "leave_active";
}

/** Whether a verdict allows a pick that carries out `picked`; `decide` allows any call. */
function allows(verdict: CeoBriefVerdict, picked: CeoBriefVerdict): boolean {
  if (verdict === "decide") return true;
  if (verdict === "unsettle" || verdict === "leave_active") return picked !== "settle";
  return picked === verdict;
}

const pickOf = (content: CeoBriefContent) =>
  content.recommended === null ? undefined : content.options[content.recommended];

/** The card without options that message the agent, for a thread that can't start a run. */
function withoutMessages(content: CeoBriefContent): CeoBriefContent {
  const options = content.options.filter((option) => !sendsMessage(option));
  if (options.length === content.options.length) return content;
  const pick = pickOf(content);
  const recommended = pick === undefined ? -1 : options.indexOf(pick);
  return { ...content, options, recommended: recommended === -1 ? null : recommended };
}

/**
 * The card with a verdict that agrees with its recommended option. On a disagreement the option's
 * stands, with low confidence: it is what one tap does, and the agent weighed it against the rest.
 */
function withPickedVerdict(content: CeoBriefContent, settled: boolean): CeoBriefContent {
  const pick = pickOf(content);
  if (pick === undefined) return content;
  const picked = verdictOf(pick, settled);
  if (allows(content.verdict, picked)) return content;
  return {
    ...content,
    verdict: picked,
    confidence: "low",
    snoozeUntil:
      picked === "snooze" ? (content.snoozeUntil ?? pick.snoozeUntil) : content.snoozeUntil,
  };
}

const SETTLED_BY: Record<string, string> = {
  user: "the user",
  agent: "the thread's agent",
};

function settledBy(source: string | null | undefined): string {
  if (source == null) return "a source that was not recorded";
  return SETTLED_BY[source] ?? `an auto-settle rule (${source})`;
}

/** The writer CEO mode uses: an agent with read-only tools, and the quick summary when it can't. */
export const layerAgent = Layer.effect(
  BriefWriter,
  Effect.gen(function* () {
    const summary = yield* makeSummaryWriter;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const threadTools = yield* BriefThreadTools;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const localTime = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });

    /** The user's notes file, cut to size; a missing or unreadable file only loses the notes. */
    const readNotes = Effect.fn("BriefWriter.agent.readNotes")(function* () {
      const configured = yield* serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.ceoBriefNotesPath),
        Effect.orElseSucceed(() => ""),
      );
      if (configured.length === 0) return null;
      const file = path.resolve(home, expandHomePath(configured, home));
      const text = yield* fileSystem
        .readFileString(file)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("CEO mode brief notes could not be read", { file, cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
      if (text === null || text.length <= BRIEF_NOTES_MAX_CHARS) return text;
      yield* Effect.logWarning("CEO mode brief notes were cut to fit", {
        file,
        chars: text.length,
      });
      return text.slice(0, BRIEF_NOTES_MAX_CHARS);
    });

    /**
     * Why a message can't start a run in the thread, if it can't: its last run failed and the folder
     * it runs in is gone, so a message to its agent fails the same way.
     */
    const runBlocker = Effect.fn("BriefWriter.agent.runBlocker")(function* (
      thread: OrchestrationV2ThreadShell,
    ) {
      const folder = thread.worktreePath;
      if (thread.status !== "failed" || folder === null) return null;
      // As a run's own start does: a folder that can't be looked at for another reason may work.
      const present = yield* fileSystem.stat(folder).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
      );
      return present
        ? null
        : `its last run failed and its working folder ${folder} is gone, so a message to its agent fails the same way until someone restores the folder`;
    });

    const attempt = Effect.fn("BriefWriter.agent.attempt")(function* (
      request: BriefRequest,
      writeCeoBrief: WriteCeoBrief,
      limit: Duration.Duration,
      cantRun: string | null,
    ) {
      const threadId = request.thread.id;
      const settledAt =
        request.reason === "settled_too_early" && request.thread.settledAt !== null
          ? DateTime.toEpochMillis(request.thread.settledAt)
          : null;
      const prompt = buildBriefPrompt({
        ...(request.recheck === undefined ? {} : { recheck: request.recheck }),
        threadId,
        title: request.thread.title,
        reason: request.reason,
        question: request.question,
        settled:
          settledAt === null
            ? null
            : {
                at: localTime.format(settledAt),
                by: settledBy(request.thread.settlementSource),
                signal: request.settledSignal,
              },
        cantRun,
        now: `${localTime.format(DateTime.toEpochMillis(yield* DateTime.now))} (${timeZone})`,
        notes: yield* readNotes(),
      });
      const card = yield* threadTools.open(threadId).pipe(
        Effect.flatMap((tools) =>
          writeCeoBrief({
            cwd: serverConfig.cwd,
            prompt,
            threadTools: tools,
            timeoutMs: Duration.toMillis(Duration.sum(limit, PROVIDER_STOP_GRACE)),
            modelSelection: request.modelSelection,
          }).pipe(Effect.mapError((cause) => new BriefWriteError({ threadId, cause }))),
        ),
        Effect.scoped,
      );
      const decoded = yield* decodeCard(card).pipe(
        Effect.mapError((cause) => new BriefWriteError({ threadId, cause })),
      );
      const runnable = cantRun === null ? decoded : withoutMessages(decoded);
      if (runnable !== decoded) {
        yield* Effect.logWarning("CEO mode brief messaged a thread that can't start a run", {
          threadId,
          dropped: decoded.options.length - runnable.options.length,
        });
      }
      const content = withPickedVerdict(runnable, request.thread.settledOverride === "settled");
      if (content !== runnable) {
        yield* Effect.logWarning("CEO mode brief's verdict disagreed with its pick", {
          threadId,
          verdict: runnable.verdict,
          picked: content.verdict,
        });
      }
      return {
        content,
        writerKind: "agent",
        modelSelection: request.modelSelection,
      } satisfies WrittenBrief;
    });

    const write: BriefWriter["Service"]["write"] = Effect.fn("BriefWriter.agent")(
      function* (request) {
        const cantRun = yield* runBlocker(request.thread);
        // The quick summary's options are next-step messages too.
        const standIn = summary(request).pipe(
          Effect.map((stand) =>
            cantRun === null ? stand : { ...stand, content: withoutMessages(stand.content) },
          ),
        );
        const instance = yield* instances.getInstance(request.modelSelection.instanceId);
        const writeCeoBrief =
          instance?.enabled === true ? instance.textGeneration.writeCeoBrief : undefined;
        if (writeCeoBrief === undefined) {
          yield* Effect.logWarning("CEO mode's brief model can't run a read-only agent", {
            threadId: request.thread.id,
            instanceId: request.modelSelection.instanceId,
          });
          const stand = yield* standIn;
          return { ...stand, fallback: { reason: "failed" }, lasting: true } satisfies WrittenBrief;
        }
        const limit = briefTimeLimit(request.modelSelection);
        const outcome = yield* attempt(request, writeCeoBrief, limit, cantRun).pipe(
          Effect.timeoutOption(limit),
          Effect.map(
            Option.match({
              onNone: () => ({ _tag: "timed_out" as const }),
              onSome: (brief) => ({ _tag: "written" as const, brief }),
            }),
          ),
          // A new state of the thread interrupts the write; only a failure falls back.
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => Effect.succeed({ _tag: "failed" as const, cause }),
          ),
        );
        if (outcome._tag === "written") return outcome.brief;
        yield* Effect.logWarning("CEO mode brief agent gave no card; the summary stands in", {
          threadId: request.thread.id,
          reason: outcome._tag,
          ...(outcome._tag === "failed" ? { cause: Cause.pretty(outcome.cause) } : {}),
        });
        const stand = yield* standIn;
        return { ...stand, fallback: { reason: outcome._tag } } satisfies WrittenBrief;
      },
    );

    return BriefWriter.of({ write });
  }),
);
