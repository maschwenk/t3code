#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-date, effecttsgo/process-env-in-effect -- A standalone replay script over one SQLite file and a model endpoint, outside the server.
/**
 * Replays recent turns where you sent the next message and scores how often one of the next-step
 * pills would have matched it in intent, judged by a stronger model. Read-only against the
 * database; model calls go to an Anthropic-compatible endpoint and are cached on disk.
 * `node apps/server/scripts/next-step-replay.ts --help`
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { NextStepPill } from "@t3tools/contracts/nextSteps";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { NextStepExample } from "@t3tools/provider-core/server/textGeneration";
import {
  buildNextStepProfilePrompt,
  buildNextStepsPrompt,
} from "@t3tools/provider-core/server/textGenerationPrompts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  cleanNextStepPills,
  EARLIER_RUNS,
  type NextStepsMessage,
  type NextStepsSubject,
  nextStepsSubject,
} from "../src/orchestration-v2/nextStepsSubject.ts";

const MAX_TURNS_PER_THREAD = 4;
const EXAMPLES = 10;

interface Turn {
  readonly runId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly completedAt: string;
  readonly subject: NextStepsSubject;
  /** What you actually sent next. */
  readonly next: string;
  readonly nextAt: string;
}

interface Variant {
  readonly name: string;
  readonly model: string;
  readonly context: "full" | "last";
  readonly learning: boolean;
}

interface Generated {
  readonly pills: ReadonlyArray<NextStepPill>;
  readonly ms: number;
  readonly promptChars: number;
  readonly error?: string;
}

type Verdict = "yes" | "partial" | "no";

const defaultDatabase = () =>
  NodePath.join(
    process.env["T3CODE_HOME"] ?? NodePath.join(NodeOS.homedir(), ".t3"),
    "userdata",
    "statev2.sqlite",
  );

const parse = <T>(json: string): T => JSON.parse(json) as T;

/** Turns that ended and were answered by a message you typed, newest first. */
export function loadTurns(database: string, sinceIso: string, limit: number): Array<Turn> {
  const db = new NodeSqlite.DatabaseSync(database, { readOnly: true });
  try {
    const runs = db
      .prepare(
        `SELECT r.run_id, r.thread_id, r.ordinal, r.completed_at, r.payload_json,
                t.title, t.project_id, t.payload_json AS thread_json
         FROM orchestration_v2_projection_runs r
         JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
         WHERE r.completed_at IS NOT NULL AND r.requested_at >= ?
           AND r.status IN ('completed', 'failed', 'interrupted', 'cancelled')
           AND t.deleted_at IS NULL
         ORDER BY r.completed_at DESC`,
      )
      .all(sinceIso) as Array<{
      run_id: string;
      thread_id: string;
      ordinal: number;
      completed_at: string;
      payload_json: string;
      title: string;
      project_id: string;
      thread_json: string;
    }>;
    const nextRun = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_runs
       WHERE thread_id = ? AND ordinal > ? ORDER BY ordinal LIMIT 1`,
    );
    const earlierRuns = db.prepare(
      `SELECT run_id FROM orchestration_v2_projection_runs
       WHERE thread_id = ? AND ordinal < ? ORDER BY ordinal DESC LIMIT ?`,
    );
    const messageById = db.prepare(
      "SELECT payload_json, created_at FROM orchestration_v2_projection_messages WHERE message_id = ?",
    );
    const messagesForRun = db.prepare(
      "SELECT payload_json FROM orchestration_v2_projection_messages WHERE run_id = ? ORDER BY created_at",
    );
    const errorForRun = db.prepare(
      `SELECT payload_json FROM orchestration_v2_projection_turn_items
       WHERE run_id = ? AND type = 'error' ORDER BY ordinal DESC LIMIT 1`,
    );
    const perThread = new Map<string, number>();
    const turns: Array<Turn> = [];
    for (const row of runs) {
      if (turns.length >= limit) break;
      if ((perThread.get(row.thread_id) ?? 0) >= MAX_TURNS_PER_THREAD) continue;
      const thread = parse<{
        lineage?: { relationshipToParent?: string | null };
        delegatedFrom?: unknown;
      }>(row.thread_json);
      if (thread.lineage?.relationshipToParent === "subagent" || thread.delegatedFrom != null) {
        continue;
      }
      const next = nextRun.get(row.thread_id, row.ordinal) as { payload_json: string } | undefined;
      if (next === undefined) continue;
      const nextPayload = parse<{ userMessageId: string; requestedAt: string }>(next.payload_json);
      const nextMessageRow = messageById.get(nextPayload.userMessageId) as
        | { payload_json: string; created_at: string }
        | undefined;
      if (nextMessageRow === undefined) continue;
      const nextMessage = parse<NextStepsMessage>(nextMessageRow.payload_json);
      const nextText = nextMessage.text.replace(/^Ultrathink:\s*/i, "").trim();
      if (
        nextMessage.createdBy !== "user" ||
        nextMessage.scheduledTaskId != null ||
        nextText === "" ||
        nextText.startsWith("/") ||
        nextMessageRow.created_at < row.completed_at
      ) {
        continue;
      }
      const run = parse<{
        id: RunId;
        status: Parameters<typeof nextStepsSubject>[0]["run"]["status"];
        startedAt: string | null;
        userMessageId: string;
      }>(row.payload_json);
      const earlierRunIds = (
        earlierRuns.all(row.thread_id, row.ordinal, EARLIER_RUNS) as Array<{ run_id: string }>
      ).map((earlier) => earlier.run_id as RunId);
      const messages = [row.run_id, ...earlierRunIds].flatMap((runId) =>
        (messagesForRun.all(runId) as Array<{ payload_json: string }>).map((message) =>
          parse<NextStepsMessage>(message.payload_json),
        ),
      );
      const errorRow = errorForRun.get(row.run_id) as { payload_json: string } | undefined;
      const error =
        errorRow === undefined
          ? null
          : (parse<{ failure?: { message?: string } }>(errorRow.payload_json).failure?.message ??
            null);
      const subject = nextStepsSubject({
        run: {
          id: run.id,
          status: run.status,
          startedAt: run.startedAt as never,
          userMessageId: run.userMessageId as never,
        },
        title: row.title,
        messages,
        earlierRunIds,
        error: run.status === "failed" ? error : null,
      });
      if (subject === null) continue;
      perThread.set(row.thread_id, (perThread.get(row.thread_id) ?? 0) + 1);
      turns.push({
        runId: row.run_id,
        threadId: row.thread_id,
        projectId: row.project_id,
        title: row.title,
        completedAt: row.completed_at,
        subject,
        next: nextText,
        nextAt: nextMessageRow.created_at,
      });
    }
    return turns;
  } finally {
    db.close();
  }
}

class ModelClient {
  readonly baseUrl: string;
  readonly token: string;
  readonly cacheDir: string;

  constructor(baseUrl: string, token: string, cacheDir: string) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.cacheDir = cacheDir;
    NodeFS.mkdirSync(cacheDir, { recursive: true });
  }

  /** Retries replies `accept` rejects, such as a cut-off or empty one, and caches only accepted ones. */
  async complete(
    model: string,
    prompt: string,
    maxTokens: number,
    accept: (text: string) => boolean,
  ) {
    const key = NodeCrypto.createHash("sha256")
      .update(`${model}\nno-thinking\n${prompt}`)
      .digest("hex");
    const cached = NodePath.join(this.cacheDir, `${key}.json`);
    if (NodeFS.existsSync(cached)) {
      return parse<{ text: string; ms: number }>(NodeFS.readFileSync(cached, "utf8"));
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = performance.now();
      try {
        const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            "x-api-key": this.token,
            authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            // Some endpoints think by default, which spends the whole budget on a short answer.
            thinking: { type: "disabled" },
            messages: [{ role: "user", content: prompt }],
          }),
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
        const body = (await response.json()) as {
          content: Array<{ type: string; text?: string }>;
        };
        const result = {
          text: body.content
            .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
            .join(""),
          ms: Math.round(performance.now() - started),
        };
        if (!accept(result.text)) throw new Error(`unusable reply: ${result.text.slice(0, 200)}`);
        NodeFS.writeFileSync(cached, JSON.stringify(result));
        return result;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
}

function extractJson<T>(text: string): T | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

async function mapLimit<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  run: (item: T, index: number) => Promise<R>,
): Promise<Array<R>> {
  const results: Array<R> = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function lastExchange(subject: NextStepsSubject): NextStepsSubject {
  return {
    requestOrigin: subject.requestOrigin,
    request: subject.request,
    steering: subject.steering,
    outcome: subject.outcome,
    reply: subject.reply,
    error: subject.error,
  };
}

const JUDGE_RULES = [
  "You are grading buttons a coding app offered after an agent's turn. Each button sends its message to the agent when tapped. Afterwards the user typed their own next message, shown below.",
  "For each button, decide whether tapping it would have asked the agent for what the user's actual message asked for.",
  '- "yes": same intent and same action, even in different words. Small extra details the user added are fine.',
  '- "partial": the right direction, but it misses a key part of what the user asked, or adds something they did not want.',
  '- "no": a different action, a different answer to the agent\'s question, or unrelated.',
  'Return only a JSON object: {"verdicts": [{"id": <number>, "match": "yes" | "partial" | "no"}]} with one entry per button.',
].join("\n");

function judgePrompt(turn: Turn, buttons: ReadonlyArray<NextStepPill>): string {
  const reply = turn.subject.reply ?? turn.subject.error ?? "(no reply)";
  return [
    JUDGE_RULES,
    "",
    "Message that started the turn:",
    turn.subject.request.slice(0, 1_500),
    "",
    "End of the agent's reply:",
    reply.slice(-2_500),
    "",
    "What the user actually sent next:",
    turn.next.slice(0, 2_000),
    "",
    "Buttons:",
    ...buttons.map((pill, index) => `[${index + 1}] ${pill.label} — sends: ${pill.message}`),
  ].join("\n");
}

const pillKey = (pill: NextStepPill) => `${pill.label}\u0000${pill.message}`;

function describeAction(
  turn: Turn,
  pills: ReadonlyArray<NextStepPill>,
  verdicts: ReadonlyMap<string, Verdict>,
): string {
  const matched = pills.find((pill) => verdicts.get(pillKey(pill)) === "yes");
  if (matched !== undefined) return `tapped "${matched.label}"`;
  return `typed instead: "${turn.next.replace(/\s+/g, " ").slice(0, 300)}"`;
}

/** Messages the fixed Settle and Snooze pills already cover. */
const SETTLE_OR_SNOOZE = /^(please\s+)?(settle|snooze)\b|\b(settle|snooze) (this|the) thread\b/i;

interface Score {
  withFixed: number;
  hits: number;
  firstHits: number;
  partialHits: number;
  pills: number;
  failures: number;
  ms: Array<number>;
  promptChars: number;
}

const percent = (part: number, whole: number) =>
  whole === 0 ? "n/a" : `${((100 * part) / whole).toFixed(1)}%`;

async function replay(input: {
  readonly database: string;
  readonly days: number;
  readonly turns: number;
  readonly warmup: number;
  readonly models: ReadonlyArray<string>;
  readonly judge: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly out: string;
  readonly concurrency: number;
}): Promise<string> {
  NodeFS.mkdirSync(input.out, { recursive: true });
  const since = new Date(Date.now() - input.days * 86_400_000).toISOString();
  const all = loadTurns(input.database, since, input.turns + input.warmup);
  // Oldest first, so examples and the profile only ever come from earlier turns.
  const chronological = all.toReversed();
  const warmup = chronological.slice(0, Math.max(0, chronological.length - input.turns));
  const evaluated = chronological.slice(warmup.length);
  const client = new ModelClient(input.baseUrl, input.token, NodePath.join(input.out, "cache"));

  const variants: Array<Variant> = input.models.flatMap((model) => {
    const short = model.replace(/^claude-/, "");
    return [
      { name: `${short} full`, model, context: "full" as const, learning: false },
      { name: `${short} last-exchange`, model, context: "last" as const, learning: false },
      { name: `${short} full+learning`, model, context: "full" as const, learning: true },
    ];
  });

  const generate = async (
    variant: Variant,
    turn: Turn,
    examples: ReadonlyArray<NextStepExample>,
    profile: string,
  ): Promise<Generated> => {
    const subject = variant.context === "full" ? turn.subject : lastExchange(turn.subject);
    const { prompt } = buildNextStepsPrompt({
      ...subject,
      ...(variant.learning ? { examples, profile } : {}),
    });
    try {
      const result = await client.complete(
        variant.model,
        prompt,
        1_024,
        (text) => extractJson<{ pills?: unknown }>(text)?.pills !== undefined,
      );
      const parsed = extractJson<{ pills?: Array<NextStepPill> }>(result.text);
      if (parsed?.pills === undefined) {
        return { pills: [], ms: result.ms, promptChars: prompt.length, error: "unparsed" };
      }
      const pills = cleanNextStepPills(
        parsed.pills.map((pill) => ({
          label: String(pill.label ?? ""),
          message: String(pill.message ?? ""),
          detail: String(pill.detail ?? ""),
        })),
      );
      return { pills, ms: result.ms, promptChars: prompt.length };
    } catch (error) {
      return { pills: [], ms: 0, promptChars: prompt.length, error: String(error) };
    }
  };

  const judgeTurn = async (turn: Turn, pills: ReadonlyArray<NextStepPill>) => {
    const unique = [...new Map(pills.map((pill) => [pillKey(pill), pill])).values()];
    const verdicts = new Map<string, Verdict>();
    if (unique.length === 0) return verdicts;
    const result = await client.complete(
      input.judge,
      judgePrompt(turn, unique),
      2_048,
      (text) => extractJson<{ verdicts?: unknown }>(text)?.verdicts !== undefined,
    );
    const parsed = extractJson<{ verdicts?: Array<{ id: number; match: Verdict }> }>(result.text);
    for (const entry of parsed?.verdicts ?? []) {
      const pill = unique[entry.id - 1];
      if (pill !== undefined) verdicts.set(pillKey(pill), entry.match);
    }
    return verdicts;
  };

  // 1. Pills without learning for every turn, which the learning variant uses as earlier offers.
  const baseVariants = variants.filter(
    (variant) => variant.context === "full" && !variant.learning,
  );
  const base = new Map<string, Generated>();
  await mapLimit(
    chronological.flatMap((turn) => baseVariants.map((variant) => ({ turn, variant }))),
    input.concurrency,
    async ({ turn, variant }) => {
      base.set(`${variant.model}\u0000${turn.runId}`, await generate(variant, turn, [], ""));
    },
  );
  // 2. Judge each turn's base pills, so earlier offers know whether you would have tapped one.
  const baseVerdicts = new Map<string, Map<string, Verdict>>();
  await mapLimit(warmup, input.concurrency, async (turn) => {
    const pills = baseVariants.flatMap(
      (variant) => base.get(`${variant.model}\u0000${turn.runId}`)?.pills ?? [],
    );
    baseVerdicts.set(turn.runId, await judgeTurn(turn, pills));
  });

  // 3. A profile learned from the warm-up turns only, by the first model, as the nightly job does.
  const exampleFor = (model: string, turn: Turn, verdicts: ReadonlyMap<string, Verdict>) => {
    const pills = base.get(`${model}\u0000${turn.runId}`)?.pills ?? [];
    return {
      projectId: turn.projectId,
      nextAt: turn.nextAt,
      example: {
        title: turn.title,
        offered: pills.map((pill) => pill.label),
        action: describeAction(turn, pills, verdicts),
      } satisfies NextStepExample,
    };
  };
  const profileModel = input.models[0] ?? "claude-haiku-5-5";
  const profileExamples = warmup
    .toReversed()
    .map(
      (turn) => exampleFor(profileModel, turn, baseVerdicts.get(turn.runId) ?? new Map()).example,
    );
  let profile = "";
  if (profileExamples.length > 0) {
    const { prompt } = buildNextStepProfilePrompt({
      previous: "",
      notes: "",
      examples: profileExamples,
    });
    const result = await client.complete(
      profileModel,
      prompt,
      2_048,
      (text) => extractJson<{ learned?: unknown }>(text)?.learned !== undefined,
    );
    profile = extractJson<{ learned?: string }>(result.text)?.learned ?? "";
  }
  NodeFS.writeFileSync(NodePath.join(input.out, "profile.md"), profile);

  // 4. Every variant on the evaluated turns; learning reads only offers answered before the turn ended.
  const evaluatedVerdicts = new Map<string, Map<string, Verdict>>();
  const examplesFor = (model: string, turn: Turn) => {
    const answered = chronological
      .filter((earlier) => earlier.nextAt < turn.completedAt && earlier.runId !== turn.runId)
      .toReversed()
      .map((earlier) =>
        exampleFor(
          model,
          earlier,
          baseVerdicts.get(earlier.runId) ?? evaluatedVerdicts.get(earlier.runId) ?? new Map(),
        ),
      );
    const sameProject = answered.filter((entry) => entry.projectId === turn.projectId);
    const rest = answered.filter((entry) => entry.projectId !== turn.projectId);
    return [...sameProject, ...rest].slice(0, EXAMPLES).map((entry) => entry.example);
  };

  const results = new Map<string, Map<string, Generated>>();
  for (const turn of evaluated) results.set(turn.runId, new Map());
  // The base variants are already generated; judge them first so learning examples can use them.
  for (const variant of baseVariants) {
    for (const turn of evaluated) {
      results.get(turn.runId)?.set(variant.name, base.get(`${variant.model}\u0000${turn.runId}`)!);
    }
  }
  await mapLimit(evaluated, input.concurrency, async (turn) => {
    const pills = baseVariants.flatMap(
      (variant) => results.get(turn.runId)?.get(variant.name)?.pills ?? [],
    );
    evaluatedVerdicts.set(turn.runId, await judgeTurn(turn, pills));
  });
  const otherVariants = variants.filter((variant) => !baseVariants.includes(variant));
  await mapLimit(
    evaluated.flatMap((turn) => otherVariants.map((variant) => ({ turn, variant }))),
    input.concurrency,
    async ({ turn, variant }) => {
      const examples = variant.learning ? examplesFor(variant.model, turn) : [];
      results.get(turn.runId)?.set(variant.name, await generate(variant, turn, examples, profile));
    },
  );
  // 5. Judge the pills no earlier pass judged.
  await mapLimit(evaluated, input.concurrency, async (turn) => {
    const known = evaluatedVerdicts.get(turn.runId) ?? new Map<string, Verdict>();
    const unjudged = otherVariants.flatMap((variant) =>
      (results.get(turn.runId)?.get(variant.name)?.pills ?? []).filter(
        (pill) => !known.has(pillKey(pill)),
      ),
    );
    const more = await judgeTurn(turn, unjudged);
    evaluatedVerdicts.set(turn.runId, new Map([...known, ...more]));
  });

  const scores = new Map<string, Score>();
  const bySubset = new Map<string, Map<string, { hits: number; total: number }>>();
  const subsetsOf = (turn: Turn) => [
    turn.subject.requestOrigin === "user" ? "turn you started" : "scheduled or automated turn",
    turn.next.split(/\s+/).length <= 12 ? "next message ≤ 12 words" : "next message > 12 words",
    turn.subject.outcome === "completed" ? "run completed" : "run failed or stopped",
  ];
  const rows: Array<unknown> = [];
  for (const turn of evaluated) {
    const verdicts = evaluatedVerdicts.get(turn.runId) ?? new Map<string, Verdict>();
    const row: Record<string, unknown> = {
      runId: turn.runId,
      title: turn.title,
      origin: turn.subject.requestOrigin,
      outcome: turn.subject.outcome,
      replyEnd: (turn.subject.reply ?? turn.subject.error ?? "").slice(-600),
      next: turn.next,
      variants: {},
    };
    for (const variant of variants) {
      const generated = results.get(turn.runId)?.get(variant.name);
      if (generated === undefined) continue;
      const score =
        scores.get(variant.name) ??
        ({
          withFixed: 0,
          hits: 0,
          firstHits: 0,
          partialHits: 0,
          pills: 0,
          failures: 0,
          ms: [],
          promptChars: 0,
        } satisfies Score);
      const matches = generated.pills.map((pill) => verdicts.get(pillKey(pill)) ?? "no");
      const hit = matches.includes("yes");
      score.hits += hit ? 1 : 0;
      score.withFixed += hit || SETTLE_OR_SNOOZE.test(turn.next.trim()) ? 1 : 0;
      score.firstHits += matches[0] === "yes" ? 1 : 0;
      score.partialHits += matches.some((match) => match !== "no") ? 1 : 0;
      score.pills += generated.pills.length;
      score.failures += generated.error === undefined ? 0 : 1;
      if (generated.ms > 0) score.ms.push(generated.ms);
      score.promptChars += generated.promptChars;
      scores.set(variant.name, score);
      for (const subset of subsetsOf(turn)) {
        const perVariant = bySubset.get(subset) ?? new Map();
        const entry = perVariant.get(variant.name) ?? { hits: 0, total: 0 };
        entry.hits += hit ? 1 : 0;
        entry.total += 1;
        perVariant.set(variant.name, entry);
        bySubset.set(subset, perVariant);
      }
      (row["variants"] as Record<string, unknown>)[variant.name] = generated.pills.map(
        (pill, index) => ({ ...pill, match: matches[index] }),
      );
    }
    rows.push(row);
  }
  NodeFS.writeFileSync(
    NodePath.join(input.out, "turns.jsonl"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );

  const median = (values: ReadonlyArray<number>) =>
    values.length === 0 ? 0 : [...values].toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;
  const lines = [
    `${evaluated.length} turns scored (${warmup.length} earlier turns used only as learning examples), judged by ${input.judge}`,
    "",
    "variant                          any pill matched  with Settle/Snooze  first pill  partial or better  avg pills  median ms  prompt tokens  failures",
  ];
  for (const variant of variants) {
    const score = scores.get(variant.name);
    if (score === undefined) continue;
    lines.push(
      [
        variant.name.padEnd(32),
        percent(score.hits, evaluated.length).padStart(16),
        percent(score.withFixed, evaluated.length).padStart(19),
        percent(score.firstHits, evaluated.length).padStart(11),
        percent(score.partialHits, evaluated.length).padStart(18),
        (score.pills / evaluated.length).toFixed(1).padStart(10),
        String(median(score.ms)).padStart(10),
        // About four characters to a token.
        String(Math.round(score.promptChars / evaluated.length / 4)).padStart(14),
        String(score.failures).padStart(9),
      ].join(" "),
    );
  }
  for (const [subset, perVariant] of bySubset) {
    lines.push("", `${subset}:`);
    for (const [name, entry] of perVariant) {
      lines.push(
        `  ${name.padEnd(32)} ${percent(entry.hits, entry.total).padStart(7)} of ${entry.total}`,
      );
    }
  }
  lines.push("", `wrote ${NodePath.join(input.out, "turns.jsonl")} and the learned profile`);
  const summary = lines.join("\n");
  NodeFS.writeFileSync(NodePath.join(input.out, "summary.txt"), summary + "\n");
  return summary;
}

const replayCommand = Command.make(
  "next-step-replay",
  {
    database: Flag.String("db").pipe(
      Flag.optional,
      Flag.withDescription("statev2.sqlite to read. Defaults to the T3 home's userdata."),
    ),
    days: Flag.Int("days").pipe(Flag.withDefault(21), Flag.withDescription("Days to look back.")),
    turns: Flag.Int("turns").pipe(Flag.withDefault(200), Flag.withDescription("Turns to score.")),
    warmup: Flag.Int("warmup").pipe(
      Flag.withDefault(100),
      Flag.withDescription("Earlier turns used only as learning examples and for the profile."),
    ),
    models: Flag.String("models").pipe(
      Flag.withDefault("claude-haiku-5-5,claude-sonnet-5-5"),
      Flag.withDescription("Comma-separated pill models to compare."),
    ),
    judge: Flag.String("judge").pipe(
      Flag.withDefault("claude-opus-5-5"),
      Flag.withDescription("The stronger model that judges matches."),
    ),
    baseUrl: Flag.String("base-url").pipe(
      Flag.optional,
      Flag.withDescription("Anthropic-compatible endpoint. Defaults to ANTHROPIC_BASE_URL."),
    ),
    out: Flag.String("out").pipe(
      Flag.withDefault(NodePath.join(NodeOS.tmpdir(), "next-step-replay")),
      Flag.withDescription("Directory for the cache, per-turn results, and summary."),
    ),
    concurrency: Flag.Int("concurrency").pipe(Flag.withDefault(6)),
  },
  ({ database, days, turns, warmup, models, judge, baseUrl, out, concurrency }) =>
    Effect.promise(() =>
      replay({
        database: Option.getOrElse(database, defaultDatabase),
        days,
        turns,
        warmup,
        models: models
          .split(",")
          .map((model) => model.trim())
          .filter((model) => model !== ""),
        judge,
        baseUrl: Option.getOrElse(
          baseUrl,
          () => process.env["ANTHROPIC_BASE_URL"] ?? "https://api.anthropic.com",
        ),
        token: process.env["ANTHROPIC_AUTH_TOKEN"] || process.env["ANTHROPIC_API_KEY"] || "",
        out,
        concurrency,
      }),
    ).pipe(Effect.flatMap(Console.log)),
).pipe(Command.withDescription("Score next-step pills against the messages you actually sent."));

if (import.meta.main) {
  Command.run(replayCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
