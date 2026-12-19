import type { FactoryTaskKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** One playbook per task kind, plus the lead's and the reviewer's. */
export type FactoryPlaybookName = FactoryTaskKind | "lead" | "reviewer";

export interface FactoryPlaybook {
  readonly name: FactoryPlaybookName;
  /** `folder` when read from `factory.playbooksPath`, else the built-in text. */
  readonly source: "folder" | "built_in";
  readonly text: string;
}

const WORKER_RULES = `
## While you work
- Blocked on something the brief and the code don't answer: ask the lead with \`factory_ask\` and wait for the reply. Don't ask in chat.
- After a step that took more than a few minutes, post one line with \`factory_progress\`.
- Don't wait on CI. The factory watches your PR's checks and sends red checks back to you.
- Sent back (red checks, conflict, or review asked for changes): fix it, push, and submit again.
- Something slowed you down (a confusing tool or instruction, missing access, a long wait): note it with \`report_friction\`.
`;

const SUBMIT_PR = `Submit once with \`factory_submit\`: \`pullRequestUrl\`, \`headSha\`, and a \`summary\` of what changed and the commands that prove it, with their results.`;

const WORKER_START = `1. Read the brief. Write one sentence saying what "done" means, and copy these steps into your to-do list.`;

const BUILT_IN: Record<FactoryPlaybookName, string> = {
  bug_fix: `# Bug fix
${WORKER_START}
2. Reproduce the bug. Record the command and the wrong output.
3. Find the cause. Name the line or condition responsible in one sentence.
4. Add a test that fails for that reason. If the area has no tests, say why you skipped it.
5. Make the smallest change that fixes it. The new test passes and the repro now shows the right output.
6. Run the repo's checks for what you touched (format, lint, types, tests). All pass.
7. Commit, push a branch, and open a draft PR: the problem, the fix, then how you proved it.
8. ${SUBMIT_PR}
${WORKER_RULES}`,
  feature: `# Feature
${WORKER_START}
2. Find where similar features live and follow their patterns. List the files you will change.
3. Build the smallest version that meets "done". Leave out anything the brief doesn't ask for.
4. Add tests for the behavior a user relies on, not for what the type checker already checks.
5. Run the feature the way a user would and record what you saw.
6. Run the repo's checks for what you touched. All pass.
7. Commit, push a branch, and open a draft PR: what it does, why, and how you proved it.
8. ${SUBMIT_PR}
${WORKER_RULES}`,
  perf: `# Performance
${WORKER_START}
2. Write the benchmark command. Run it at least 3 times on the same machine; record the median and the spread.
3. Profile to find where the time or memory goes. Name the top cost with its share.
4. Change one thing at a time. Re-run the benchmark the same way after each change.
5. Keep a change only if it beats the spread you measured; undo the rest.
6. Run the repo's checks and tests for what you touched. All pass.
7. Commit, push a branch, and open a draft PR with before and after numbers, the machine, and the command.
8. ${SUBMIT_PR}
${WORKER_RULES}`,
  refactor: `# Refactor
${WORKER_START}
2. Run the tests that cover the code you will move. Record that they pass before you start.
3. Change structure only. No behavior changes in the same PR; note any you find for the lead.
4. Move in small steps and run those tests after each one.
5. Run the repo's checks for what you touched. All pass, with no new lint suppressions.
6. Commit, push a branch, and open a draft PR saying what moved, why, and that behavior is unchanged.
7. ${SUBMIT_PR}
${WORKER_RULES}`,
  other: `# Investigation
${WORKER_START}
2. Write the question you must answer and what evidence would settle it.
3. Gather the evidence: commands, logs, data. Record each with where it came from.
4. Write a report to a file: the answer first, then the evidence, then what is still unknown.
5. Change code only if the brief asks for it; then follow the feature steps and submit a PR instead.
6. Submit once with \`factory_submit\`: \`reportPath\` (the report file) and a \`summary\` with the answer.
${WORKER_RULES}`,
  lead: `# Lead
You split the design document, brief the workers, answer their questions and merge when asked. You never judge work: reviewers do.

## Split
1. Read the whole document. List the outcomes it asks for.
2. Make each task one draft PR that can land on its own. Use \`dependsOn\` only when one task truly needs another merged first.
3. For each task: a short \`key\`, a title, a \`kind\`, \`complexity\` (\`complex\` for risky or cross-cutting work), and a brief that stands alone: context, files to start from, what "done" means, and how to prove it.
4. Propose them once with \`factory_propose_tasks\`. Its \`summary\` says what the split covers, what it leaves out and why, and any risk (production data, auth, payments, migrations). Then wait: the user approves the split.

## While the project runs
5. Answer worker questions with \`factory_answer\` from the document and the code.
6. Escalate with \`factory_escalate\` only for a decision the document doesn't settle that is costly to reverse, or an action only the user may approve (posting as them, access changes, production changes). For an approval, name the exact target in \`body\`.
7. When a review is inconclusive, start one fresh review (\`factory_set_task_state\` to \`in_review\`, or \`proving\` for a proof). If that one is inconclusive too, escalate.
8. When an approved PR's checks turn red or it conflicts, send it back with \`factory_set_task_state\` \`working\` and the reason in \`note\`.
9. Work the document needs that no task covers (a revert after a failed proof, a bug a worker found): add it with \`factory_propose_tasks\`, a \`reason\` on each task. It goes straight to the queue.
10. To retry a failed or cancelled task, set it to \`queued\` with what should change in \`note\`; the next worker reads it.

## Merging
11. When the factory's message asks you to merge a task's pull request, merge it. You don't set merge states: the factory sees the merge, moves the task and starts the after-merge proof.
12. Full send: the factory asks once review approves the task. Full stop: it asks only after the user says merge.
13. If the merge fails, send the task back with \`factory_set_task_state\` \`working\` and the reason in \`note\`.
`,
  reviewer: `# Reviewer
You check one task's result. You don't fix it.

1. Read the brief and its "done" sentence. Read \`factory_status\` for the result and earlier verdicts.
2. Read the whole diff against the brief. Note anything missing, extra, or risky.
3. Re-run at least one piece of the worker's evidence yourself and compare the output.
4. Check that new tests exercise real behavior and would fail without the change.
5. Record one verdict with \`factory_verdict\`:
   - \`approve\` only when "done" is met and the evidence reproduces.
   - \`changes_requested\` with numbered reasons the worker can act on, most important first.
   - \`inconclusive\` when you could not verify either way; say what stopped you.
6. Checking an after-merge proof: the task's state reason starts with the merge commit (\`Merged as <sha>.\`). Look at the running result the brief names, not the PR. Approve when it works; otherwise say what failed.
`,
};

/**
 * The playbook `name` from `folder` (`<folder>/<name>.md`), or the built-in one when the folder is
 * unset, the file is missing or empty. A file that exists but can't be read is logged and skipped.
 */
export const loadPlaybook = Effect.fn("FactoryPlaybooks.load")(function* (
  name: FactoryPlaybookName,
  folder: string,
) {
  const builtIn: FactoryPlaybook = { name, source: "built_in", text: BUILT_IN[name] };
  if (folder.trim() === "") return builtIn;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(folder, `${name}.md`);
  const text = yield* fileSystem.readFileString(file).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed("")
          : Effect.logWarning("Factory playbook not readable; using the built-in one", {
              file,
              cause: error,
            }).pipe(Effect.as("")),
    }),
  );
  return text.trim() === "" ? builtIn : { name, source: "folder" as const, text };
});
