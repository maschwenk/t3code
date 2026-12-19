import type { FactoryProject, FactoryTask, FactoryVerdict } from "@t3tools/contracts";

import type { LeadItem, WorkerContinuation } from "./factoryPlan.ts";

const documentLine = (project: FactoryProject) =>
  project.document.kind === "url"
    ? `Design document (URL): ${project.document.location}`
    : `Design document (file on this machine): ${project.document.location}`;

/** The lead's first message: who it is, the document, and its playbook. */
export const leadPrompt = (project: FactoryProject, playbook: string) =>
  `You lead the agent factory project "${project.title}".
${documentLine(project)}
The work lands in this thread's project and its repository.

${
  project.splitApprovedAt === null
    ? "Read the document and propose the split with `factory_propose_tasks`. The user approves it before any worker starts. After that the factory"
    : "The user already approved this project's split and it is running; you take over from an earlier lead, so read `factory_status` before you act. The factory"
} starts workers, waits for checks, starts reviewers and runs the after-merge proof. It wakes you with one message whenever something needs you; act on every item with your factory tools, then end your turn. Never wait or poll. \`factory_status\` shows the whole project.

Never review or judge work, and never edit files in this checkout.

${playbook}`;

const resultLines = (task: FactoryTask) => {
  const result = task.result;
  if (result === null) return "Nothing submitted yet.";
  return result.kind === "pull_request"
    ? `Pull request: ${result.pullRequestUrl} (head ${result.headSha})\nWorker's summary:\n${result.summary}`
    : `Report: ${result.filePath}\nWorker's summary:\n${result.summary}`;
};

/** A worker's first message: the brief, its kind's playbook, and how to report. */
export const workerPrompt = (input: {
  readonly project: FactoryProject;
  readonly task: FactoryTask;
  readonly playbook: string;
  readonly continuation: WorkerContinuation | null;
  /** Why the task came back to a worker: the lead's note on reopening it, or what happened. */
  readonly note: string | null;
}) => {
  const { project, task, continuation, note } = input;
  const earlier =
    continuation === null
      ? ""
      : `
## Earlier attempt
Another worker's attempt at this task was sent back. ${
          continuation.branch === null
            ? "Start from its pull request below."
            : `Your worktree starts from its branch \`${continuation.branch}\`.`
        }
${continuation.result?.kind === "pull_request" ? `Its pull request: ${continuation.result.pullRequestUrl}. Push your commits to that pull request's branch and submit that pull request again.` : ""}
${
  continuation.reviews.length === 0
    ? ""
    : `What the reviews asked for, oldest first:\n${continuation.reviews.map((reasons, index) => `${index + 1}. ${reasons}`).join("\n")}`
}
`;
  return `You are a worker in the agent factory project "${project.title}". Your task: "${task.title}" (${task.kind}${task.complexity === "complex" ? ", complex" : ""}).

## Brief
${task.brief}
${note === null ? "" : `\n## Why this task is back\n${note}\n`}${earlier}
## Playbook
Copy these steps into your to-do list before you start, then follow them.

${input.playbook}`;
};

const verdictLines = (history: ReadonlyArray<FactoryVerdict>) =>
  history.length === 0
    ? ""
    : `\n## Earlier verdicts, oldest first\n${history.map((verdict) => `- ${verdict.stage} ${verdict.verdict}: ${verdict.reasons}`).join("\n")}\n`;

/** A reviewer's or proof checker's first message. */
export const reviewerPrompt = (input: {
  readonly project: FactoryProject;
  readonly task: FactoryTask;
  readonly stage: "review" | "proof";
  readonly history: ReadonlyArray<FactoryVerdict>;
  readonly playbook: string;
}) => {
  const { project, task, stage } = input;
  const job =
    stage === "review"
      ? `Check the submitted work against the brief. ${task.result?.kind === "pull_request" ? `Your worktree is at the submitted head ${task.result.headSha}; its required checks passed.` : ""}`
      : `The pull request was merged${task.mergeSha ? ` as ${task.mergeSha}, and your worktree is at that commit` : ""}. Run the after-merge check the worker's summary describes against what is live now, and judge whether it proves the change works.`;
  return `You are the ${stage === "review" ? "reviewer" : "after-merge proof checker"} of one task in the agent factory project "${project.title}": "${task.title}" (${task.kind}).

${job}
Record exactly one verdict with \`factory_verdict\`, then end your turn. Never edit, push or merge.

## Brief
${task.brief}

## Submitted
${resultLines(task)}
${verdictLines(input.history)}
${input.playbook}`;
};

/** One wake-up for the lead with every item that arrived together. */
export const leadWake = (project: FactoryProject, items: ReadonlyArray<LeadItem>) =>
  `Factory update for "${project.title}" (${items.length} item${items.length === 1 ? "" : "s"}):

${items.map((entry, index) => `${index + 1}. ${entry.text}`).join("\n\n")}

Act on each with your factory tools, then end your turn.`;
