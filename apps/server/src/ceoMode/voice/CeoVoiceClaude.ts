import type {
  ServerSettings as ServerSettingsValue,
  TextGeneratorConfig,
} from "@t3tools/contracts/settings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defaultCeoVoiceModelSelection } from "@t3tools/shared/serverSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../../config.ts";
import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import type { VoiceToolCall } from "./voiceActions.ts";
import { VOICE_BACKEND_SYSTEM_PROMPT, VOICE_BACKEND_TOOLS } from "./voiceBackendPrompt.ts";
import { cliTurnPrompt, cliTurnReply } from "./voiceCliTurn.ts";

/**
 * Sonnet answers every voice turn. Over one HTTP call with adaptive thinking at low effort, a
 * spoken pick took a median 1.2 s in testing; starting the Claude CLI per turn took 1.8 s.
 */
const VOICE_BACKEND_MODEL = "claude-sonnet-5-5";
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_TOKENS = 4_096;
const REPLY_TIMEOUT = "20 seconds";

export interface ClaudeMessage {
  readonly role: "user" | "assistant";
  readonly content: string | ReadonlyArray<unknown>;
}

export interface ClaudeReply {
  /** The Anthropic text generator over HTTP, or the Claude CLI as T3's Claude settings run it. */
  readonly route: "http" | "cli";
  readonly stopReason: string | null;
  /** The blocks as received, sent back unchanged when a tool result follows. */
  readonly content: ReadonlyArray<unknown>;
  readonly toolCalls: ReadonlyArray<VoiceToolCall>;
  readonly text: string;
  readonly ms: number;
}

export class CeoVoiceClaudeError extends Schema.TaggedError<CeoVoiceClaudeError>()(
  "CeoVoiceClaudeError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

const decodeReply = Schema.decodeUnknownEffect(
  Schema.Struct({
    stop_reason: Schema.NullOr(Schema.String),
    content: Schema.Array(Schema.Unknown),
  }),
);
const decodeToolUse = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("tool_use"),
    id: Schema.String,
    name: Schema.String,
    input: Schema.Unknown,
  }),
);
const decodeText = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
);

/**
 * The Anthropic text generator the voice backend calls: the one thread titles use when it is
 * Anthropic, else the first enabled one by id. Null when none is set up.
 */
function voiceBackendGenerator(
  settings: Pick<ServerSettingsValue, "textGenerators" | "textGenerationModelSelection">,
): TextGeneratorConfig | null {
  const candidates = Object.entries(settings.textGenerators)
    .filter(([, config]) => config.kind === "anthropic" && config.enabled)
    .toSorted(([left], [right]) => left.localeCompare(right));
  const preferred = candidates.find(
    ([id]) => id === settings.textGenerationModelSelection.instanceId,
  );
  return (preferred ?? candidates[0])?.[1] ?? null;
}

/** `<base URL>/messages`, as the text generator itself calls it. */
function messagesUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.search = "";
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/messages`;
  return url.toString();
}

const REQUEST_BASE = {
  model: VOICE_BACKEND_MODEL,
  max_tokens: MAX_TOKENS,
  thinking: { type: "adaptive" },
  output_config: { effort: "low" },
  system: [
    { type: "text", text: VOICE_BACKEND_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
  ],
  tools: VOICE_BACKEND_TOOLS,
};

/**
 * Claude for CTO mode's voice: through the Anthropic text generator in settings when there is
 * one, else through the Claude CLI the way next-step pills run it, so a fresh install works.
 */
export class CeoVoiceClaude extends Context.Service<
  CeoVoiceClaude,
  {
    readonly ask: (
      messages: ReadonlyArray<ClaudeMessage>,
    ) => Effect.Effect<ClaudeReply, CeoVoiceClaudeError>;
  }
>()("t3/ceoMode/voice/CeoVoiceClaude") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const failed = (detail: string) => new CeoVoiceClaudeError({ detail });
  // One fixed folder: Claude Code keeps an entry for every folder it runs in.
  const cliDirectory = path.join(serverConfig.providerStatusCacheDir, "ceo-voice");

  const viaGenerator = Effect.fn("CeoVoiceClaude.viaGenerator")(function* (
    config: TextGeneratorConfig,
    messages: ReadonlyArray<ClaudeMessage>,
  ) {
    const apiKey = yield* requireSettingsSecret(resolver, config.apiKey).pipe(
      Effect.mapError((cause) => failed(cause.message)),
    );
    let request = HttpClientRequest.post(messagesUrl(config.baseUrl)).pipe(
      HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
      HttpClientRequest.bodyJsonUnsafe({ ...REQUEST_BASE, messages }),
    );
    if (apiKey !== "") request = HttpClientRequest.setHeader(request, "x-api-key", apiKey);
    const startedAt = yield* Clock.currentTimeMillis;
    const response = yield* http.execute(request).pipe(
      // A redirect could carry the key to another origin.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError(() => failed("Couldn't reach the Anthropic text generator.")),
    );
    const json = yield* response.json.pipe(Effect.orElseSucceed((): unknown => undefined));
    if (response.status < 200 || response.status >= 300) {
      return yield* failed(`The Anthropic text generator returned HTTP ${response.status}.`);
    }
    const reply = yield* decodeReply(json).pipe(
      Effect.mapError(() =>
        failed("The Anthropic text generator sent a reply CTO mode can't read."),
      ),
    );
    const endedAt = yield* Clock.currentTimeMillis;
    return {
      route: "http",
      stopReason: reply.stop_reason,
      content: reply.content,
      toolCalls: reply.content.flatMap((block) =>
        Option.match(decodeToolUse(block), {
          onNone: () => [],
          onSome: ({ id, name, input }) => [{ id, name, input }],
        }),
      ),
      text: reply.content
        .flatMap((block) =>
          Option.match(decodeText(block), { onNone: () => [], onSome: ({ text }) => [text] }),
        )
        .join(" ")
        .trim(),
      ms: endedAt - startedAt,
    } satisfies ClaudeReply;
  });

  const viaCli = Effect.fn("CeoVoiceClaude.viaCli")(function* (
    settings: ServerSettingsValue,
    messages: ReadonlyArray<ClaudeMessage>,
  ) {
    yield* fileSystem
      .makeDirectory(cliDirectory, { recursive: true })
      .pipe(Effect.mapError(() => failed("Couldn't make the folder Claude runs in.")));
    const startedAt = yield* Clock.currentTimeMillis;
    const output = yield* textGeneration
      .ceoVoiceTurn({
        cwd: cliDirectory,
        prompt: cliTurnPrompt(messages),
        modelSelection: defaultCeoVoiceModelSelection(settings),
      })
      .pipe(Effect.mapError((error) => failed(`Claude couldn't answer: ${error.detail}`)));
    const endedAt = yield* Clock.currentTimeMillis;
    return cliTurnReply(output, endedAt - startedAt);
  });

  const ask: CeoVoiceClaude["Service"]["ask"] = Effect.fn("CeoVoiceClaude.ask")(
    function* (messages) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failed("Couldn't read this environment's settings.")),
      );
      const config = voiceBackendGenerator(settings);
      return config === null
        ? yield* viaCli(settings, messages)
        : yield* viaGenerator(config, messages);
    },
    (effect) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: REPLY_TIMEOUT,
          orElse: () => Effect.fail(failed("Claude took too long to answer.")),
        }),
      ),
  );

  return CeoVoiceClaude.of({ ask });
});

export const layer = Layer.effect(CeoVoiceClaude, make);
