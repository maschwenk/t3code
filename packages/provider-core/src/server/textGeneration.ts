import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import type { BranchNamingOptions } from "@t3tools/contracts/settings";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type { TextGenerationPolicy } from "./textGenerationPolicy.ts";
import type { ChangeProducer, ThreadTitleForkSource } from "./textGenerationPrompts.ts";
import type { CeoBriefCardJson } from "@t3tools/contracts/ceoMode";
import type { NextStepPill } from "@t3tools/contracts/nextSteps";

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  threadContext?: string | undefined;
  producedBy?: ReadonlyArray<ChangeProducer> | undefined;
  policy?: TextGenerationPolicy | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  naming?: BranchNamingOptions | undefined;
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
  /** Limits the model's answer, and separately any wait for a provider update. Startup is not counted. */
  responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  linkedContext?: string | undefined;
  cwd: string;
  message: string;
  projectTitle?: string | undefined;
  previousTitle?: string | undefined;
  forkSource?: ThreadTitleForkSource | undefined;
  /** Titles of the existing threads the message names by chip, link, or id. */
  referencedThreadTitles?: ReadonlyArray<string> | undefined;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  instructions?: string | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export interface ThreadTitleGenerationResult {
  title: string;
  needsRefinement?: boolean | undefined;
  /** The model would not title the thread, so `title` is not one. */
  declined?: boolean | undefined;
}

export interface CompletionTriageInput {
  cwd: string;
  /** The message that started the turn. */
  request: string;
  /** The agent's last reply in the turn. */
  reply: string;
  /** The last reply from each of the few runs before this turn, newest first. */
  earlierReplies?: ReadonlyArray<string>;
  modelSelection: ModelSelection;
}

export interface CompletionTriageResult {
  notify: boolean;
}

export interface ThreadIconPickInput {
  cwd: string;
  title: string;
  /** `icons` answers with one of `candidates`; `emoji` with one emoji not in `avoid`. */
  mode: "icons" | "emoji";
  candidates: ReadonlyArray<string>;
  avoid: ReadonlyArray<string>;
  /** Set on a retry after the first answer repeated an icon another thread uses. */
  rejected?: string;
  modelSelection: ModelSelection;
}

export interface ThreadIconPickResult {
  icon: string;
}

export interface CompletionSummaryInput {
  cwd: string;
  /** The thread's title, which the alert already shows above the summary. */
  title: string;
  /** The message that started the run. */
  request: string;
  /** The agent's last reply in the run. */
  reply: string;
  modelSelection: ModelSelection;
}

export interface CompletionSummaryResult {
  summary: string;
}

/** What an armed watch checks, for a model to judge whether it watches the right thing. */
export type WatchReviewSubject =
  | {
      readonly kind: "command";
      readonly label: string;
      readonly command: string;
      /** The directory the command runs in. */
      readonly directory: string;
      readonly everyMs: number;
      readonly armedForMs: number;
      readonly lastCheckAgoMs: number | null;
      readonly consecutiveFailures: number;
      readonly lastError: string | null;
      /** The stdout of the last successful check; null before one succeeded. */
      readonly lastOutput: string | null;
    }
  | {
      readonly kind: "pullRequest";
      readonly repository: string;
      readonly number: number;
      readonly url: string;
      /** From the thread's last sync of the pull request; null when it was never read. */
      readonly title: string | null;
      readonly state: string | null;
      readonly watchedForMs: number;
    };

export interface WatchReviewInput {
  cwd: string;
  watch: WatchReviewSubject;
  threadTitle: string;
  /** The user's own latest message in the thread, not a wake. */
  latestUserMessage: string | null;
  latestReply: string | null;
  /** The reason an earlier review gave for judging this watch wrong, when the agent kept it. */
  previousWarning: string | null;
  modelSelection: ModelSelection;
}

export interface WatchReviewResult {
  verdict: "ok" | "wrong";
  reason: string;
}

export interface SettlementReplyCheckInput {
  cwd: string;
  /** The message that started the run. */
  request: string;
  /** Who sent `request`: the user, a scheduled task, or anything else automated. */
  requestOrigin: "user" | "scheduled" | "automated";
  /** The agent's last reply in the run. */
  reply: string;
  pullRequestState: "merged" | "closed";
  /** True when the pull request merged or closed after the run that wrote `reply` ended. */
  pullRequestFinishedAfterReply: boolean;
  modelSelection: ModelSelection;
}

export interface SettlementReplyCheckResult {
  needsUser: boolean;
}

/** One earlier set of next-step pills and what the user did with it. */
export interface NextStepExample {
  /** The thread the pills were offered in. */
  readonly title: string;
  /** The labels offered, in order. */
  readonly offered: ReadonlyArray<string>;
  /** What the user did, in plain words, such as `tapped "Push and open draft PR"`. */
  readonly action: string;
}

export interface NextStepsInput {
  cwd: string;
  title?: string | undefined;
  /** Who sent `request`: the user, a scheduled task, or anything else automated. */
  requestOrigin: "user" | "scheduled" | "automated";
  /** The message that started the run. */
  request: string;
  /** Messages the user sent while the run was working, oldest first. */
  steering?: ReadonlyArray<string> | undefined;
  outcome: "completed" | "failed" | "stopped";
  /** The agent's last reply in the run, when it wrote one. */
  reply: string | null;
  /** Why the run failed, when it did. */
  error?: string | null | undefined;
  /** Messages the user typed before `request`, newest first. */
  earlierRequests?: ReadonlyArray<string> | undefined;
  /** Recent pills and what the user did with each, newest first. */
  examples?: ReadonlyArray<NextStepExample> | undefined;
  /** How the user answers: their own notes and what was learned from earlier pills. */
  profile?: string | null | undefined;
  modelSelection: ModelSelection;
}

export interface NextStepsResult {
  pills: ReadonlyArray<NextStepPill>;
}

export interface NextStepProfileInput {
  cwd: string;
  /** The current "Learned" section, empty the first time. */
  previous: string;
  /** The user's own notes, which the summary must not repeat or contradict. */
  notes: string;
  /** Recent pills and what the user did with each, newest first. */
  examples: ReadonlyArray<NextStepExample>;
  modelSelection: ModelSelection;
}

export interface NextStepProfileResult {
  learned: string;
}

export interface CeoVoiceTurnInput {
  cwd: string;
  /** One spoken request as a single prompt: the instructions, the tools and the conversation. */
  prompt: string;
  modelSelection: ModelSelection;
}

export interface CeoVoiceTurnResult {
  /** A spoken answer when no tool is called; empty otherwise. */
  say: string;
  /** Each tool to call, with its input written as a JSON object in a string. */
  toolCalls: ReadonlyArray<{ readonly name: string; readonly input: string }>;
}

export interface ReviewGuideStackLayer {
  readonly number: number;
  readonly title: string | null;
  readonly headSha: string | null;
  readonly state: "open" | "closed" | "merged";
}

export interface ReviewGuideGenerationInput {
  /** A scratch checkout of the pull request's head. */
  cwd: string;
  /** The project folder the checkout was made from; the user's own relative paths resolve here. */
  projectCwd: string;
  number: number;
  title: string;
  description: string;
  baseBranch: string;
  baseCommit: string;
  settledReview: string;
  instructions?: string | undefined;
  stack?: ReadonlyArray<ReviewGuideStackLayer> | undefined;
  modelSelection: ModelSelection;
  projectId?: ProjectId | null | undefined;
}

export type ReviewGuideGenerationResult = Omit<
  PullRequestReviewGuide,
  "headSha" | "generatedAt" | "modelSelection"
>;

export interface TranscriptionPostProcessingInput {
  cwd: string;
  prompt: string;
  modelSelection: ModelSelection;
}

export interface TranscriptionPostProcessingResult {
  transcription: string;
}

/** A session on this server's MCP endpoint that can only read. */
export interface ReadOnlyThreadTools {
  readonly url: string;
  /** The `Authorization` header value. */
  readonly authorization: string;
}

export interface CeoBriefInput {
  cwd: string;
  /** The writer's instructions, any notes of the user's, and the thread to read. */
  prompt: string;
  /** The only T3 tools the agent gets: thread reads through a read-only session. */
  threadTools: ReadOnlyThreadTools;
  /** The agent is stopped after this long. */
  timeoutMs: number;
  modelSelection: ModelSelection;
}

export interface ProviderTextGeneration {
  readonly generateTranscriptionPostProcessing: (
    input: TranscriptionPostProcessingInput,
  ) => Effect.Effect<TranscriptionPostProcessingResult, TextGenerationError>;

  readonly generateCommitMessage: (
    input: CommitMessageGenerationInput,
  ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

  readonly generatePrContent: (
    input: PrContentGenerationInput,
  ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

  readonly generateBranchName: (
    input: BranchNameGenerationInput,
  ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

  readonly generateThreadTitle: (
    input: ThreadTitleGenerationInput,
  ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

  readonly generateReviewGuide: (
    input: ReviewGuideGenerationInput,
  ) => Effect.Effect<ReviewGuideGenerationResult, TextGenerationError>;

  readonly triageCompletion: (
    input: CompletionTriageInput,
  ) => Effect.Effect<CompletionTriageResult, TextGenerationError>;

  /** One sentence for a phone alert saying what a finished run did. */
  readonly summarizeCompletion: (
    input: CompletionSummaryInput,
  ) => Effect.Effect<CompletionSummaryResult, TextGenerationError>;

  /** One icon for a thread's title, from the candidates or as an emoji. */
  readonly pickThreadIcon: (
    input: ThreadIconPickInput,
  ) => Effect.Effect<ThreadIconPickResult, TextGenerationError>;

  /** Whether an armed watch is checking the thing its thread is waiting for. */
  readonly reviewWatch: (
    input: WatchReviewInput,
  ) => Effect.Effect<WatchReviewResult, TextGenerationError>;

  /** Whether a run's last reply still needs the user before its pull request settles the thread. */
  readonly checkSettlementReply: (
    input: SettlementReplyCheckInput,
  ) => Effect.Effect<SettlementReplyCheckResult, TextGenerationError>;

  /** The messages the user is likely to send next after a run, offered as pills. */
  readonly suggestNextPrompt: (
    input: NextStepsInput,
  ) => Effect.Effect<NextStepsResult, TextGenerationError>;

  /** Rewrites the learned part of the user's next-step profile from what they did with pills. */
  readonly summarizeNextStepProfile: (
    input: NextStepProfileInput,
  ) => Effect.Effect<NextStepProfileResult, TextGenerationError>;

  /**
   * Runs an agent that reads one thread through `threadTools` and checks pull requests with
   * read-only commands, and returns its CEO mode card. Fails when the provider cannot hold the
   * agent to read-only tools.
   */
  readonly writeCeoBrief?: (
    input: CeoBriefInput,
  ) => Effect.Effect<CeoBriefCardJson, TextGenerationError>;

  /** Answers one request in CEO mode's voice with the tools to call, which the server checks. */
  readonly ceoVoiceTurn: (
    input: CeoVoiceTurnInput,
  ) => Effect.Effect<CeoVoiceTurnResult, TextGenerationError>;
}
