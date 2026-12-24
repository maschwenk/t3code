import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as NextStepPills from "../orchestration-v2/NextStepPills.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as AlertText from "../push/alertText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import { makeClaudeTextGeneration } from "../textGeneration/ClaudeTextGeneration.ts";
import * as BriefAgent from "./BriefAgent.ts";
import { type BriefRequest, BriefWriter } from "./BriefWriter.ts";
import { minutesAgo, threadShell } from "./testkit.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const layerTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-brief-agent-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const modelSelection: ModelSelection = createModelSelection(
  ProviderInstanceId.make("claudeAgent"),
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
);

const request: BriefRequest = {
  thread: threadShell("upload-retries", { title: "Add upload retries" }),
  reason: "finished",
  briefKey: "run:upload-retries",
  runId: threadShell("upload-retries").latestRunId,
  question: null,
  modelSelection,
  settledSignal: null,
};

/**
 * A card as the agent returns it, with a first label too long for a button. JSON text, as the
 * agent writes it: its options carry `then`, which in code would make them look like promises.
 */
const agentCard: Record<string, unknown> = JSON.parse(`{
  "verdict": "decide",
  "confidence": "high",
  "headline": "Added retries to the upload client; its pull request is green and waits for review.",
  "needs": "Merge the pull request or ask for changes.",
  "pendingQuestion": null,
  "options": [
    {
      "label": "Merge pull request 42 now that every check passed and review is done",
      "messageToThread": "Merge example/repo#42 and confirm the release job starts.",
      "then": "keep",
      "snoozeUntil": null,
      "outsideEffect": "Merges example/repo#42 into main on GitHub in your name."
    },
    {
      "label": "Hold until tomorrow",
      "messageToThread": null,
      "then": "snooze",
      "snoozeUntil": "2026-12-11T08:00:00-05:00",
      "outsideEffect": null
    }
  ],
  "recommended": 0,
  "spokenText": "The upload retries are ready. Merge pull request 42.",
  "snoozeUntil": null,
  "wakeReason": null,
  "looseEnds": [
    {
      "kind": "pr",
      "what": "example/repo#42 is open and approved",
      "evidence": "gh pr view: OPEN, APPROVED",
      "coveredBy": null
    }
  ],
  "factsDigest": "example/repo#42=open-approved",
  "unverified": []
}`);

/** The same thread, settled by its agent half an hour ago, with a promise in its last reply. */
const settledRequest: BriefRequest = {
  ...request,
  thread: threadShell("upload-retries", {
    title: "Add upload retries",
    settledOverride: "settled",
    settledAt: minutesAgo(30),
    settlementSource: "agent",
  }),
  reason: "settled_too_early",
  settledSignal: "promises",
};

interface VerdictCase {
  readonly case: string;
  /** Replaces these fields of the agent's card. */
  readonly card: Record<string, unknown>;
  readonly settled: boolean;
  readonly verdict: string;
  readonly recommended: number;
  readonly snoozeUntil: string | null;
}

const verdictCases: ReadonlyArray<VerdictCase> = [
  {
    case: "the pick leaves a settled thread settled while the verdict says unsettle",
    card: JSON.parse(`{
      "verdict": "unsettle",
      "options": [
        { "label": "Leave it settled", "messageToThread": null, "then": "settle" },
        {
          "label": "Take the retry limit from settings",
          "messageToThread": "Read the retry limit from settings instead of the constant, then settle.",
          "then": "keep"
        }
      ],
      "recommended": 0
    }`),
    settled: true,
    verdict: "settle",
    recommended: 0,
    snoozeUntil: null,
  },
  {
    case: "the pick merges while the verdict says snooze",
    card: { verdict: "snooze" },
    settled: false,
    verdict: "decide",
    recommended: 0,
    snoozeUntil: null,
  },
  {
    case: "the pick holds until tomorrow while the verdict says settle",
    card: { verdict: "settle", recommended: 1 },
    settled: false,
    verdict: "snooze",
    recommended: 1,
    snoozeUntil: "2026-12-11T08:00:00-05:00",
  },
];

const resultMessage = (structuredOutput: unknown) =>
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 9,
    usage: { input_tokens: 40, output_tokens: 900, cache_read_input_tokens: 120_000 },
    structured_output: structuredOutput,
  });

function claudeInstance(textGeneration: ProviderTextGeneration): ProviderInstance {
  const driverKind = ProviderDriverKind.make("claudeAgent");
  return {
    instanceId: modelSelection.instanceId,
    driverKind,
    continuationIdentity: { driverKind, continuationKey: "claudeAgent" },
    displayName: undefined,
    enabled: true,
    // The writer reads only `enabled` and `textGeneration` from an instance.
    snapshot: {} as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration,
  };
}

interface FakeAgent {
  /** The fake CLI's script; the text-generation fixture, answering with `output`, by default. */
  readonly source?: string;
  readonly output?: string;
  readonly exitCode?: number;
  readonly stdinMustContain?: string;
  readonly notes?: string;
  /** The brief model's provider is off, so no agent can run. */
  readonly providerOff?: boolean;
}

interface Harness {
  readonly writer: BriefWriter["Service"];
  /** What the fake CLI was started with, the MCP config it was given and the shell it was told. */
  readonly launch: Effect.Effect<{
    readonly argv: ReadonlyArray<string>;
    readonly mcpConfig: unknown;
    readonly shell: string | null;
  }>;
  /** What the fake CLI read on stdin: the agent's prompt. */
  readonly prompt: Effect.Effect<string>;
  readonly sessions: Ref.Ref<{ readonly opened: number; readonly closed: number }>;
  readonly summaries: Ref.Ref<number>;
  /** The `./gh` the agent was given. */
  readonly readOnlyGh: string;
}

// The GitHub CLI the agent's `./gh` wraps: signed in to github.com and one enterprise host.
const FAKE_GH = `
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(JSON.stringify({
    hosts: {
      "github.com": [{ state: "success" }],
      "ghes.example.com": [{ state: "success" }],
    },
  }));
} else {
  process.stdout.write("ran\\n");
}
`;

/** The agent writer over the real Claude runner, whose `claude` is a fake CLI on PATH. */
function withAgentWriter<A, E, R>(
  agent: FakeAgent,
  run: (harness: Harness) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-brief-agent-" });
    const binDir = path.join(dir, "bin");
    const fixture = yield* fs.readFileString(
      yield* path.fromFileUrl(
        new URL("../textGeneration/testing/ClaudeTextGeneration.fixture.mjs", import.meta.url),
      ),
    );
    writeFakeCli({
      directory: binDir,
      name: "claude",
      platform: yield* HostProcess.Platform,
      source: agent.source ?? fixture,
    });
    writeFakeCli({
      directory: binDir,
      name: "gh",
      platform: yield* HostProcess.Platform,
      source: FAKE_GH,
    });
    const argsLog = path.join(dir, "launch.json");
    const stdinLog = path.join(dir, "prompt.txt");
    const hostEnv = yield* HostProcess.Environment;
    const pathDelimiter = (yield* HostProcess.isWindows) ? ";" : ":";
    const environment: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(hostEnv).filter(([name]) => !name.startsWith("T3_FAKE_CLAUDE_")),
      ),
      T3_FAKE_CLAUDE_OUTPUT: agent.output ?? "",
      T3_FAKE_CLAUDE_EXPECTED_TOOLS: "Bash",
      T3_FAKE_CLAUDE_ARGS_LOG: argsLog,
      T3_FAKE_CLAUDE_STDIN_LOG: stdinLog,
      ...(agent.exitCode === undefined ? {} : { T3_FAKE_CLAUDE_EXIT_CODE: String(agent.exitCode) }),
      ...(agent.stdinMustContain === undefined
        ? {}
        : { T3_FAKE_CLAUDE_STDIN_MUST_CONTAIN: agent.stdinMustContain }),
      PATH: `${binDir}${pathDelimiter}${hostEnv.PATH ?? ""}`,
    };
    const textGeneration = yield* makeClaudeTextGeneration(
      decodeClaudeSettings({}),
      environment,
      Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
    );
    const notesFile = path.join(dir, "brief-notes.md");
    if (agent.notes !== undefined) yield* fs.writeFileString(notesFile, agent.notes);
    const sessions = yield* Ref.make({ opened: 0, closed: 0 });
    const summaries = yield* Ref.make(0);
    const writer = yield* BriefWriter.pipe(
      Effect.provide(
        BriefAgent.layerAgent.pipe(
          Layer.provide(
            Layer.succeed(BriefAgent.BriefThreadTools)({
              open: () =>
                Effect.acquireRelease(
                  Ref.update(sessions, (count) => ({ ...count, opened: count.opened + 1 })).pipe(
                    Effect.as({
                      url: "http://127.0.0.1:9/mcp",
                      authorization: "Bearer read-only-session",
                    }),
                  ),
                  () => Ref.update(sessions, (count) => ({ ...count, closed: count.closed + 1 })),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () =>
                Effect.succeed(
                  agent.providerOff === true
                    ? { ...claudeInstance(textGeneration), enabled: false }
                    : claudeInstance(textGeneration),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(AlertText.AlertText)({
              completionSummary: () =>
                Ref.update(summaries, (count) => count + 1).pipe(
                  Effect.as("Added upload retries."),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(NextStepPills.NextStepPills)({
              awaitPills: () =>
                Effect.succeed([
                  { label: "Push the branch", message: "Push it.", detail: "Pushes." },
                ]),
            }),
          ),
          Layer.provide(
            ServerSettings.layerTest(
              agent.notes === undefined ? {} : { ceoBriefNotesPath: notesFile },
            ),
          ),
        ),
      ),
    );
    const launch = fs.readFileString(argsLog).pipe(
      Effect.map(
        (text) =>
          JSON.parse(text) as {
            readonly argv: ReadonlyArray<string>;
            readonly mcpConfig: unknown;
            readonly shell: string | null;
          },
      ),
      Effect.orDie,
    );
    const readOnlyGh = path.join(
      (yield* ServerConfig.ServerConfig).providerStatusCacheDir,
      "claude-brief",
      "gh",
    );
    const prompt = fs.readFileString(stdinLog).pipe(Effect.orDie);
    return yield* run({ writer, launch, prompt, sessions, summaries, readOnlyGh });
  }).pipe(Effect.scoped);
}

const flagValue = (argv: ReadonlyArray<string>, flag: string) => argv[argv.indexOf(flag) + 1];

/** Runs the agent's `./gh` the way its Bash tool would. */
const runGh = (file: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return { exitCode: yield* spawner.exitCode(ChildProcess.make(file, args)) };
  }).pipe(Effect.scoped, Effect.orDie);

it.layer(layerTest)("BriefAgent", (it) => {
  it.effect(
    "decodes the agent's card, cutting a long label at a word, from an agent held to read-only tools",
    () =>
      withAgentWriter(
        {
          output: resultMessage(agentCard),
          notes: "Repositories under example-old moved to example-new.",
          // The user's notes and the thread reach the agent's prompt.
          stdinMustContain: "Repositories under example-old moved to example-new.",
        },
        ({ writer, launch, sessions, readOnlyGh }) =>
          Effect.gen(function* () {
            const written = yield* writer.write(request);
            expect(written.writerKind).toBe("agent");
            expect(written.fallback).toBeUndefined();
            expect(written.modelSelection).toEqual(modelSelection);
            const [merge, hold] = written.content.options;
            expect(merge?.label).toBe("Merge pull request 42 now that every check…");
            expect(merge?.label.length).toBeLessThanOrEqual(48);
            expect(merge?.outsideEffect).toBe(
              "Merges example/repo#42 into main on GitHub in your name.",
            );
            expect(hold).toMatchObject({
              after: "snooze",
              snoozeUntil: "2026-12-11T08:00:00-05:00",
              outsideEffect: null,
            });
            expect(written.content.looseEnds).toHaveLength(1);
            // Its verdict agrees with its pick, so it stands as written.
            expect(written.content).toMatchObject({ verdict: "decide", confidence: "high" });

            const { argv, mcpConfig, shell } = yield* launch;
            expect(flagValue(argv, "--permission-mode")).toBe("dontAsk");
            // Bash hands a pattern that matched nothing to ./gh as written, where zsh would fail.
            expect(shell).toBe("/bin/bash");
            expect(flagValue(argv, "--tools")).toBe("Bash");
            expect(flagValue(argv, "--setting-sources")).toBe("");
            expect(argv).toContain("--strict-mcp-config");
            // Exactly five thread reads and the read commands of ./gh; no other way to the GitHub
            // CLI, and nothing that sends, settles, snoozes, pushes, merges or comments.
            expect(flagValue(argv, "--allowedTools")?.split(",")).toEqual([
              "mcp__t3-code__t3_thread_read",
              "mcp__t3-code__t3_thread_list",
              "mcp__t3-code__list_thread_pull_requests",
              "mcp__t3-code__t3_thread_search",
              "mcp__t3-code__list_scheduled_tasks",
              "Bash(./gh pr view *)",
              "Bash(./gh pr checks *)",
              "Bash(./gh pr list *)",
              "Bash(./gh repo view *)",
              "Bash(./gh run view *)",
              "Bash(./gh run list *)",
              "Bash(./gh api *)",
            ]);
            expect(flagValue(argv, "--disallowedTools")?.split(",")).toEqual(
              expect.arrayContaining([
                "Bash(./gh api* -X*)",
                "Bash(./gh api* --method*)",
                "Bash(./gh api* -f*)",
                "Bash(./gh api* --input*)",
                "Bash(*GH_HOST*)",
                "Bash(*>*)",
                "Bash(*~*)",
                "Bash(cd *)",
                "Bash(pushd *)",
                "Bash(env *)",
              ]),
            );
            // The ./gh it got runs reads on the hosts gh is signed in to and refuses any other.
            if (!(yield* HostProcess.isWindows)) {
              expect(
                (yield* runGh(readOnlyGh, ["api", "--hostname", "ghes.example.com", "user"]))
                  .exitCode,
              ).toBe(0);
              expect(
                (yield* runGh(readOnlyGh, ["api", "--hostname", "evil.example", "user"])).exitCode,
              ).not.toBe(0);
            }
            // The only MCP server is T3's, through the read-only session.
            expect(mcpConfig).toEqual({
              mcpServers: {
                "t3-code": {
                  type: "http",
                  url: "http://127.0.0.1:9/mcp",
                  headers: { Authorization: "Bearer read-only-session" },
                },
              },
            });
            expect(yield* Ref.get(sessions)).toEqual({ opened: 1, closed: 1 });
          }),
      ),
  );

  it.effect(
    "takes null as the default where the JSON schema given to the agent lets it write null",
    () =>
      withAgentWriter(
        {
          output: resultMessage({
            ...agentCard,
            looseEnds: null,
            factsDigest: null,
            unverified: null,
          }),
        },
        ({ writer }) =>
          Effect.gen(function* () {
            const written = yield* writer.write(request);
            expect(written.writerKind).toBe("agent");
            expect(written.fallback).toBeUndefined();
            expect(written.content).toMatchObject({
              looseEnds: [],
              factsDigest: "",
              unverified: [],
            });
          }),
      ),
  );

  it.effect("says so when the writer left out what a message does outside the thread", () =>
    withAgentWriter(
      {
        output: resultMessage({
          ...agentCard,
          options: JSON.parse(`[
            {
              "label": "Post the release note",
              "messageToThread": "Post the release note in the team channel.",
              "then": "keep"
            },
            { "label": "Hold until tomorrow", "messageToThread": null, "then": "snooze" },
            {
              "label": "Rebase the branch",
              "messageToThread": "Rebase the branch on main and push it.",
              "then": "keep",
              "outsideEffect": null
            }
          ]`),
        }),
      },
      ({ writer }) =>
        Effect.gen(function* () {
          const written = yield* writer.write(request);
          expect(written.writerKind).toBe("agent");
          const [post, hold, rebase] = written.content.options;
          // Null would tell the user the post does nothing outside the thread.
          expect(post?.outsideEffect).toMatch(/^Not stated/);
          expect(hold?.outsideEffect).toBeNull();
          // The writer said the rebase does nothing outside the thread.
          expect(rebase?.outsideEffect).toBeNull();
        }),
    ),
  );

  it.effect.each(verdictCases)(
    "gives the card its pick's verdict, with low confidence, when $case",
    ({ card, settled, verdict, recommended, snoozeUntil }) =>
      withAgentWriter({ output: resultMessage({ ...agentCard, ...card }) }, ({ writer }) =>
        Effect.gen(function* () {
          const written = yield* writer.write(settled ? settledRequest : request);
          expect(written.writerKind).toBe("agent");
          expect(written.content).toMatchObject({
            verdict,
            confidence: "low",
            recommended,
            snoozeUntil,
          });
        }),
      ),
  );

  it.effect.each([
    {
      case: "its last run failed and its folder is gone",
      status: "failed",
      folder: "gone",
      cantRun: true,
      sendsMessage: [false],
      recommended: null,
    },
    {
      case: "its last run failed but its folder is there",
      status: "failed",
      folder: "there",
      cantRun: false,
      sendsMessage: [true, false],
      recommended: 0,
    },
    {
      case: "its folder is gone but its last run completed",
      status: "completed",
      folder: "gone",
      cantRun: false,
      sendsMessage: [true, false],
      recommended: 0,
    },
  ] as const)(
    "offers to message the thread's agent only when the thread can start a run: $case",
    ({ status, folder, cantRun, sendsMessage, recommended }) =>
      withAgentWriter({ output: resultMessage(agentCard) }, ({ writer, prompt }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const there = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-brief-folder-" });
          const written = yield* writer.write({
            ...request,
            thread: threadShell("upload-retries", {
              title: "Add upload retries",
              status,
              worktreePath: folder === "there" ? there : path.join(there, "gone"),
            }),
          });
          expect(written.writerKind).toBe("agent");
          expect(written.content.options.map((option) => option.messageToThread !== null)).toEqual(
            sendsMessage,
          );
          expect(written.content.recommended).toBe(recommended);
          // The agent is told why, so it can say in `needs` what to fix first.
          expect((yield* prompt).includes("can't start a run: its last run failed")).toBe(cantRun);
        }),
      ),
  );

  it.effect("leaves the quick summary's messages off a thread that can't start a run", () =>
    withAgentWriter({ output: resultMessage(agentCard), providerOff: true }, ({ writer }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const there = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-brief-folder-" });
        const written = yield* writer.write({
          ...request,
          thread: threadShell("upload-retries", {
            status: "failed",
            worktreePath: path.join(there, "gone"),
          }),
        });
        expect(written.writerKind).toBe("summary");
        expect(written.content.options).toEqual([]);
      }),
    ),
  );

  it.effect.each([
    { case: "the CLI exits with an error", output: "", exitCode: 1 },
    {
      case: "the card is missing its verdict",
      output: resultMessage({ ...agentCard, verdict: undefined }),
      exitCode: 0,
    },
  ])("shows the summary, marked failed, when $case", ({ output, exitCode }) =>
    withAgentWriter({ output, exitCode }, ({ writer, sessions }) =>
      Effect.gen(function* () {
        const written = yield* writer.write(request);
        expect(written.writerKind).toBe("summary");
        expect(written.fallback).toEqual({ reason: "failed" });
        // A failed run may work next time, so CEO mode may try the writer again.
        expect(written.lasting).toBeUndefined();
        expect(written.content.headline).toBe("Added upload retries.");
        expect(written.content.options.map((option) => option.label)).toEqual(["Push the branch"]);
        expect(yield* Ref.get(sessions)).toEqual({ opened: 1, closed: 1 });
      }),
    ),
  );

  it.effect(
    "shows the summary for good, opening no session, when the brief model's provider is off",
    () =>
      withAgentWriter(
        { output: resultMessage(agentCard), providerOff: true },
        ({ writer, sessions }) =>
          Effect.gen(function* () {
            const written = yield* writer.write(request);
            expect(written.writerKind).toBe("summary");
            expect(written.fallback).toEqual({ reason: "failed" });
            expect(written.lasting).toBe(true);
            expect(yield* Ref.get(sessions)).toEqual({ opened: 0, closed: 0 });
          }),
      ),
  );

  it.effect(
    "stops an agent that runs past its time limit and shows the summary, marked timed out",
    () =>
      Effect.gen(function* () {
        const probe = yield* makeProcessProbe;
        yield* withAgentWriter({ source: processProbeSource(probe.port) }, ({ writer, sessions }) =>
          Effect.gen(function* () {
            const fiber = yield* writer.write(request).pipe(Effect.forkScoped);
            yield* probe.started;
            yield* TestClock.adjust(BriefAgent.briefTimeLimit(modelSelection));
            const written = yield* Fiber.join(fiber);
            yield* probe.exited;
            expect(written.writerKind).toBe("summary");
            expect(written.fallback).toEqual({ reason: "timed_out" });
            expect(yield* Ref.get(sessions)).toEqual({ opened: 1, closed: 1 });
          }),
        );
      }),
  );

  it.effect(
    "a write cancelled because its thread changed stops the agent and writes no summary",
    () =>
      Effect.gen(function* () {
        const probe = yield* makeProcessProbe;
        yield* withAgentWriter(
          { source: processProbeSource(probe.port) },
          ({ writer, sessions, summaries }) =>
            Effect.gen(function* () {
              const fiber = yield* writer.write(request).pipe(Effect.forkScoped);
              yield* probe.started;
              yield* Fiber.interrupt(fiber);
              yield* probe.exited;
              const exit = yield* Fiber.await(fiber);
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
              expect(yield* Ref.get(sessions)).toEqual({ opened: 1, closed: 1 });
              expect(yield* Ref.get(summaries)).toBe(0);
            }),
        );
      }),
  );
});
