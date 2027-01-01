import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import type { ProviderTextGeneration } from "./textGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildReviewGuidePrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";
import { CeoBriefCardJson } from "@t3tools/contracts/ceoMode";
import type { ReadOnlyThreadTools } from "./textGeneration.ts";
import {
  buildCompletionSummaryPrompt,
  buildCompletionTriagePrompt,
  buildNextStepProfilePrompt,
  buildCeoVoiceTurnPrompt,
  buildNextStepsPrompt,
  buildSettlementReplyPrompt,
  buildThreadIconPrompt,
  buildWatchReviewPrompt,
} from "./textGenerationPrompts.ts";

export const TranscriptionPostProcessingOutput = Schema.Struct({ transcription: Schema.String });

// Only for runners that decode JSON from plain text: with an enforced schema, also asking for
// a JSON object makes some models put a JSON string inside the "transcription" field.
const TRANSCRIPTION_JSON_REPLY_INSTRUCTION =
  'Return only a JSON object with a single "transcription" string containing the cleaned transcript. This response format overrides any output-format instructions above. Do not include Markdown fences or commentary.';

export type Operation = keyof ProviderTextGeneration;

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  readonly prompt: string;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** Bounds the model's answer; a runner that times it itself excludes its provider's startup. */
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
  /** Investigate cwd with read-only tools across turns; fail if the runner cannot guarantee read-only access. */
  readonly investigate?:
    | {
        readonly timeoutMs: number;
        /** cwd holds the content under review; paths the user configured resolve here instead. */
        readonly projectCwd: string;
      }
    | undefined;
  /**
   * Read threads through `threadTools` and pull requests with read-only commands, across turns;
   * fail if the runner cannot hold the agent to exactly those tools.
   */
  readonly readThreads?:
    | {
        readonly timeoutMs: number;
        readonly threadTools: ReadOnlyThreadTools;
      }
    | undefined;
}

const INVESTIGATION_TIMEOUT_MS = 15 * 60_000;

export const investigationUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot investigate a checkout read-only. Choose another review guide model, or source control writer model when none is set.`,
  });

const threadReadingUnsupported = (operation: Operation, provider: string) =>
  new TextGenerationError({
    operation,
    detail: `${provider} cannot limit an agent to reading threads. Choose another CTO mode brief model.`,
  });

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

/** For a runner that can investigate a checkout but cannot hold an agent to thread reads. */
export const withoutThreadReading =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.readThreads
      ? Effect.fail(threadReadingUnsupported(request.operation, provider))
      : run(request);

export const withoutInvestigation =
  (provider: string, run: Runner): Runner =>
  (request) =>
    request.investigate
      ? Effect.fail(investigationUnsupported(request.operation, provider))
      : withoutThreadReading(provider, run)(request);

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

export const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

export function fromRunner(
  name: string,
  runner: Runner,
  options?: {
    readonly timesResponse?: boolean;
    /** The runner makes the model reply in `outputSchema`, so prompts need not ask for JSON. */
    readonly enforcesOutputSchema?: boolean;
  },
): ProviderTextGeneration {
  const run: Runner = options?.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));

  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        referencedThreadTitles: input.referencedThreadTitles,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
      ...("declined" in generated && generated.declined ? { declined: true } : {}),
    };
  });

  const generateTranscriptionPostProcessing: ProviderTextGeneration["generateTranscriptionPostProcessing"] =
    Effect.fn(`${name}.generateTranscriptionPostProcessing`)(function* (input) {
      return yield* run({
        operation: "generateTranscriptionPostProcessing",
        cwd: input.cwd,
        prompt: options?.enforcesOutputSchema
          ? input.prompt
          : `${input.prompt}\n\n${TRANSCRIPTION_JSON_REPLY_INSTRUCTION}`,
        outputSchema: TranscriptionPostProcessingOutput,
        modelSelection: input.modelSelection,
      });
    });

  const generateReviewGuide: ProviderTextGeneration["generateReviewGuide"] = Effect.fn(
    `${name}.generateReviewGuide`,
  )(function* (input) {
    return yield* run({
      operation: "generateReviewGuide",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      investigate: { timeoutMs: INVESTIGATION_TIMEOUT_MS, projectCwd: input.projectCwd },
      ...buildReviewGuidePrompt(input),
    });
  });

  const triageCompletion: ProviderTextGeneration["triageCompletion"] = Effect.fn(
    `${name}.triageCompletion`,
  )(function* (input) {
    return yield* run({
      operation: "triageCompletion",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCompletionTriagePrompt(input),
    });
  });

  const summarizeCompletion: ProviderTextGeneration["summarizeCompletion"] = Effect.fn(
    `${name}.summarizeCompletion`,
  )(function* (input) {
    return yield* run({
      operation: "summarizeCompletion",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCompletionSummaryPrompt(input),
    });
  });

  const pickThreadIcon: ProviderTextGeneration["pickThreadIcon"] = Effect.fn(
    `${name}.pickThreadIcon`,
  )(function* (input) {
    return yield* run({
      operation: "pickThreadIcon",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildThreadIconPrompt(input),
    });
  });

  const reviewWatch: ProviderTextGeneration["reviewWatch"] = Effect.fn(`${name}.reviewWatch`)(
    function* (input) {
      return yield* run({
        operation: "reviewWatch",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        ...buildWatchReviewPrompt(input),
      });
    },
  );

  const checkSettlementReply: ProviderTextGeneration["checkSettlementReply"] = Effect.fn(
    `${name}.checkSettlementReply`,
  )(function* (input) {
    return yield* run({
      operation: "checkSettlementReply",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildSettlementReplyPrompt(input),
    });
  });

  const suggestNextPrompt: ProviderTextGeneration["suggestNextPrompt"] = Effect.fn(
    `${name}.suggestNextPrompt`,
  )(function* (input) {
    return yield* run({
      operation: "suggestNextPrompt",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildNextStepsPrompt(input),
    });
  });

  const summarizeNextStepProfile: ProviderTextGeneration["summarizeNextStepProfile"] = Effect.fn(
    `${name}.summarizeNextStepProfile`,
  )(function* (input) {
    return yield* run({
      operation: "summarizeNextStepProfile",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildNextStepProfilePrompt(input),
    });
  });

  const writeCeoBrief: NonNullable<ProviderTextGeneration["writeCeoBrief"]> = Effect.fn(
    `${name}.writeCeoBrief`,
  )(function* (input) {
    return yield* run({
      operation: "writeCeoBrief",
      cwd: input.cwd,
      prompt: input.prompt,
      outputSchema: CeoBriefCardJson,
      modelSelection: input.modelSelection,
      readThreads: { timeoutMs: input.timeoutMs, threadTools: input.threadTools },
    });
  });

  const ceoVoiceTurn: ProviderTextGeneration["ceoVoiceTurn"] = Effect.fn(`${name}.ceoVoiceTurn`)(
    function* (input) {
      return yield* run({
        operation: "ceoVoiceTurn",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        ...buildCeoVoiceTurnPrompt(input),
      });
    },
  );

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generateReviewGuide,
    triageCompletion,
    summarizeCompletion,
    pickThreadIcon,
    reviewWatch,
    checkSettlementReply,
    suggestNextPrompt,
    summarizeNextStepProfile,
    ceoVoiceTurn,
    generateTranscriptionPostProcessing,
    writeCeoBrief,
  } satisfies ProviderTextGeneration;
}
