# MCP tool use

Check how Claude and Codex use T3 tools in replayed threads. The [runner](run.ts) takes T3's
instructions, tool descriptions and schemas from this checkout. [Templates](#templates) supply
the harness prompt and native tools. A model simulates the shell except in [PR diff cases](#pull-request-diff-cases).

## Run

Run from `evals/` after `vp i` at the repo root. Start without keys or model calls:

```sh
pnpm mcp-tool-use --dry-run --case review-round-uses-thread-send
pnpm mcp-tool-use --context
```

`--dry-run` prints request bodies. Omit `--case` to build all cases for the selected harness.
`--context` reports the size of T3's instructions and schemas.

Live runs cost money. Set up the agent **and** shell model:

- Claude and the default Haiku shell use `ANTHROPIC_API_KEY` in the repo root `.env`.
  Override the Messages API endpoint with `T3CODE_EVAL_ANTHROPIC_URL`.
- Codex uses a [CLIProxyAPI provider](../shared/proxy.ts) in `$CODEX_HOME/config.toml`
  (default `~/.codex/config.toml`). Set `base_url` and `env_key` or `experimental_bearer_token`
  in its provider table. Selection order is `T3CODE_EVAL_MODEL_PROVIDER`, a custom
  `model_provider`, then `vibeproxy`. Use `--shell-model gpt-6.1-terra` for a proxy-only run.
  Keep combined proxy concurrency below 12. The cost estimate excludes proxy charges.

Run the first command before editing and the second afterward. Keep both models and sample
settings the same. Use `--cases mcp-tool-use/cases/<file>.ndjson` for a whole suite.

```sh
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/before
pnpm mcp-tool-use --case review-round-uses-thread-send --out runs/after \
  --baseline runs/before/results.jsonl --stop-on-regression
```

Check `summary.md` and `results.jsonl` in each output directory. Errors count toward cost
but drop out of pass rates. By default, two samples run and a split gets a third.
`--stop-on-regression` stops when a case that passed every baseline sample now fails at
least half its samples. `--regression-budget N` tolerates N such cases.

To check grader changes without new calls, run `pnpm mcp-tool-use:regrade runs/before/results.jsonl`.
Regrading reuses saved tool results. Rerun the case if you change the simulated world.
A changed grade on a truncated turn cannot tell you how the turn would have finished.

## Add a case

Follow the [eval workflow](../README.md#add-an-eval). Add a JSON line to the relevant
[case file](cases/). See `McpToolUseCase` in [run.ts](run.ts) for the schema.

- Cite the source and use fictional data. Pair failures (`bad`) with correct behavior
  (`guard`) and ordinary tasks (`control`). Reproduce the failure before fixing it.
- Set both `setup.world.cwd` and `setup.world.files` when the project matters. Otherwise
  the template suggests a T3 checkout and the simulated shell may invent matching files.
- Use `setup.role: "outside-client"` for external MCP clients without T3's instructions.
  An empty prompt resumes a top-level thread after a prior tool result. Side chats and
  subagents need a prompt. Use `resultFile` for a repo-relative fixture.
- `expect.calls` matches partial arguments. Require `success: true` when a failed attempt
  should not count. Use `everyCall` to check every invocation and `sameArgs` for stable
  retry IDs. See the [device](device-grading.ts), [file link](file-link-grading.ts)
  and [secret](secret-grading.ts) graders for specialized checks.

## Browser goal cases

`cases/browser-goal.ndjson` checks when agents hand click-through navigation to a `preview_execute` `goal` step. `browser-goal-unknown-menus` asks for a page several unknown menus deep. The two controls, `browser-goal-control-visible-field` and `browser-goal-control-known-url`, must not use one. The cases use authored Acme pages.

Passes of 3 per model, run through a gateway set in `EVAL_ANTHROPIC_URL` on 2026-11-10. "Before" is the text that shipped the goal step; "after" adds the guidance sentence.

| Case                               | Opus 5.5 before → after | Sonnet 5.5 before → after |
| ---------------------------------- | ----------------------- | ------------------------- |
| browser-goal-unknown-menus         | 0/3 → 3/3               | 0/3 → 3/3                 |
| browser-goal-control-visible-field | 3/3 → 3/3               | 3/3 → 3/3                 |
| browser-goal-control-known-url     | 3/3 → 3/3               | 3/3 → 3/3                 |

Before the guidance sentence, both models loaded the preview tools without `preview_execute` and clicked one turn at a time. A first wording ("menus you haven't seen") fixed Opus but not Sonnet, which clicked the first visible link by hand.

## Pull request diff cases

[PR diff cases](cases/pull-request-diffs.ndjson) set `world.pullRequestMachine`. They run
real commands in disposable Git repos under [macOS sandbox-exec](pull-request-machine.ts).
The sandbox denies network and home directory access. Unsupported commands appear under
`unanswered` and make the sample an error. Compare `--diff-design current` with `inline`,
`files` or `file` on the same cases. Check answer quality before comparing token use.

## PR tools vs raw CLIs

`raw` removes T3's PR, CI and issue tools and skips histories that already called them.
Compare tasks both arms can complete separately from tasks that require a T3 capability.

```sh
cases=mcp-tool-use/cases/pr-tools-vs-cli.ndjson
pnpm mcp-tool-use --cases "$cases" --arm tools --out runs/tools
pnpm mcp-tool-use --cases "$cases" --arm raw --out runs/raw
pnpm mcp-tool-use:compare runs/tools/results.jsonl runs/raw/results.jsonl
```

## Templates

When the harness prompt or native tools change, capture a T3 turn through CLIProxyAPI with
MCP connected. Keep the raw capture outside the repo. For each harness (`claude` or `codex`):

```sh
harness=claude
pnpm mcp-tool-use:trim-capture "$harness" /path/to/capture.json "mcp-tool-use/templates/$harness.json.gz"
gzip -dc "mcp-tool-use/templates/$harness.json.gz" | less
```

Inspect the trimmed output for user data before committing. Compare full runs with the old
and new templates.
