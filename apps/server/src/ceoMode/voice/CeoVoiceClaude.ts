import type {
  ServerSettings as ServerSettingsValue,
  TextGeneratorConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { VoiceToolCall } from "./voiceActions.ts";
import { VOICE_BACKEND_SYSTEM_PROMPT, VOICE_BACKEND_TOOLS } from "./voiceBackendPrompt.ts";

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

/** Claude, reached through the Anthropic text generator in settings, for CEO mode's voice. */
export class CeoVoiceClaude extends Context.Service<
  CeoVoiceClaude,
  {
    /** Whether an enabled Anthropic text generator is set up. */
    readonly configured: Effect.Effect<boolean>;
    readonly ask: (
      messages: ReadonlyArray<ClaudeMessage>,
    ) => Effect.Effect<ClaudeReply, CeoVoiceClaudeError>;
  }
>()("t3/ceoMode/voice/CeoVoiceClaude") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const failed = (detail: string) => new CeoVoiceClaudeError({ detail });

  const configured = serverSettings.getSettings.pipe(
    Effect.map((settings) => voiceBackendGenerator(settings) !== null),
    Effect.orElseSucceed(() => false),
  );

  const ask: CeoVoiceClaude["Service"]["ask"] = Effect.fn("CeoVoiceClaude.ask")(
    function* (messages) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => failed("Couldn't read this environment's settings.")),
      );
      const config = voiceBackendGenerator(settings);
      if (config === null) return yield* failed("No Anthropic text generator is set up.");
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
          failed("The Anthropic text generator sent a reply CEO mode can't read."),
        ),
      );
      const endedAt = yield* Clock.currentTimeMillis;
      return {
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
    },
    (effect) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: REPLY_TIMEOUT,
          orElse: () => Effect.fail(failed("The Anthropic text generator took too long.")),
        }),
      ),
  );

  return CeoVoiceClaude.of({ configured, ask });
});

export const layer = Layer.effect(CeoVoiceClaude, make);
