import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadLoadEntry,
  ThreadLoadReason,
  ThreadLoadUsage,
} from "@t3tools/contracts/resourceTelemetry";
import {
  formatThreadLoadCores as formatCores,
  formatThreadLoadMemory,
} from "@t3tools/client-runtime/thread-load-format";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export { formatThreadLoadMemory };

export function formatThreadLoadCores(cores: number, resolve: MessageResolver = mSource): string {
  return resolve(msg({ context: "CPU cores in use" })`${{ cores: formatCores(cores) }} cores`);
}

function dollars(usd: number): string {
  return usd < 9.95 ? usd.toFixed(1) : String(Math.round(usd));
}

export function formatThreadLoadSpend(
  usdPerHour: number,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg({ context: "cost in US dollars per hour" })`$${{ amount: dollars(usdPerHour) }}/h`,
  );
}

function spokenSpend(usdPerHour: number, resolve: MessageResolver): string {
  return resolve(
    msg({ context: "cost in US dollars per hour" })`$${{ amount: dollars(usdPerHour) }} per hour`,
  );
}

export interface ThreadLoadPart {
  readonly kind: "leftRunning" | ThreadLoadReason;
  readonly text: string;
  /** For screen readers: "$31 per hour" rather than "$31/h". */
  readonly spoken: string;
  /** Over the server's floor, or processes left running. */
  readonly emphasized: boolean;
}

/** The badge's pieces: a crossed floor always shows; other usage shows when it is not zero. */
export function threadLoadParts(
  entry: ThreadLoadEntry,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ThreadLoadPart> {
  const crossed = (reason: ThreadLoadReason) => entry.reasons.includes(reason);
  const parts: ThreadLoadPart[] = [];
  if (entry.leftRunning) {
    const text = resolve(
      msg({ context: "processes still running after the agent stopped" })`Left running`,
    );
    parts.push({ kind: "leftRunning", text, spoken: text, emphasized: true });
  }
  // The server rounds cores and dollars to 0.1 and memory to 100 MB, so zero is zero.
  if (entry.cpuCores > 0 || crossed("cpu")) {
    const text = formatThreadLoadCores(entry.cpuCores, resolve);
    parts.push({ kind: "cpu", text, spoken: text, emphasized: crossed("cpu") });
  }
  if (entry.memoryBytes > 0 || crossed("memory")) {
    const text = formatThreadLoadMemory(entry.memoryBytes);
    parts.push({ kind: "memory", text, spoken: text, emphasized: crossed("memory") });
  }
  if (entry.usdPerHour > 0 || crossed("spend")) {
    parts.push({
      kind: "spend",
      text: formatThreadLoadSpend(entry.usdPerHour, resolve),
      spoken: spokenSpend(entry.usdPerHour, resolve),
      emphasized: crossed("spend"),
    });
  }
  return parts;
}

/**
 * What the row shows: Left running and the floors the thread crossed. The other numbers are in
 * the breakdown, since a phone row has no room for them beside the machine and branch.
 */
export function threadLoadBadgeParts(
  entry: ThreadLoadEntry,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ThreadLoadPart> {
  const parts = threadLoadParts(entry, resolve);
  return entry.reasons.length > 0 ? parts.filter((part) => part.emphasized) : parts;
}

export function threadLoadSummary(
  entry: ThreadLoadEntry,
  resolve: MessageResolver = mSource,
): string {
  return threadLoadParts(entry, resolve)
    .map((part) => part.text)
    .join(" · ");
}

export function threadLoadAccessibilityLabel(
  entry: ThreadLoadEntry,
  resolve: MessageResolver = mSource,
): string {
  return threadLoadParts(entry, resolve)
    .map((part) => part.spoken)
    .join(", ");
}

function usageText(usage: ThreadLoadUsage, resolve: MessageResolver): string {
  return [
    formatThreadLoadCores(usage.cpuCores, resolve),
    formatThreadLoadMemory(usage.memoryBytes),
    formatThreadLoadSpend(usage.usdPerHour, resolve),
  ].join(" · ");
}

export interface ThreadLoadBreakdownLine {
  readonly label: string;
  readonly value: string;
}

export interface ThreadLoadBreakdown {
  readonly title: string;
  readonly leftRunningNote: string | null;
  /** The root thread and each child; empty when the thread has no children. */
  readonly threads: ReadonlyArray<ThreadLoadBreakdownLine>;
  readonly processes: ReadonlyArray<ThreadLoadBreakdownLine>;
  /** Empty when the family used no tokens in the last hour. */
  readonly tokens: ReadonlyArray<ThreadLoadBreakdownLine>;
  readonly costNote: string;
}

/** What tapping the badge shows. `titleOf` reads a child's title from the client's threads. */
export function threadLoadBreakdown(
  entry: ThreadLoadEntry,
  titleOf: (threadId: ThreadId) => string | null,
  resolve: MessageResolver = mSource,
): ThreadLoadBreakdown {
  const leftRunning = resolve(
    msg({ context: "processes still running after the agent stopped" })`left running`,
  );
  const tokens = [
    { label: resolve(msg({ context: "input tokens" })`Input`), value: entry.tokens.input },
    { label: resolve(msg("Cache read")), value: entry.tokens.cacheRead },
    { label: resolve(msg("Cache write")), value: entry.tokens.cacheWrite },
    { label: resolve(msg({ context: "output tokens" })`Output`), value: entry.tokens.output },
  ];
  return {
    title: threadLoadSummary(entry, resolve),
    leftRunningNote: entry.leftRunning
      ? resolve(msg("No agent is working, but processes this thread started are still running."))
      : null,
    threads:
      entry.children.length === 0
        ? []
        : [
            {
              label: resolve(
                msg({ context: "the main thread, apart from its subagents" })`This thread`,
              ),
              value: usageText(entry.own, resolve),
            },
            ...entry.children.map((child) => ({
              label: titleOf(child.threadId) ?? child.threadId.slice(0, 8),
              value: usageText(child, resolve),
            })),
          ],
    processes: entry.topProcesses.map((process) => ({
      label: process.name,
      value: [
        formatThreadLoadCores(process.cpuCores, resolve),
        formatThreadLoadMemory(process.memoryBytes),
        ...(process.leftRunning ? [leftRunning] : []),
      ].join(" · "),
    })),
    tokens: tokens.some((token) => token.value > 0)
      ? tokens.map((token) => ({ label: token.label, value: formatTokens(token.value) }))
      : [],
    costNote: resolve(
      msg`${{ cost: formatThreadLoadSpend(entry.usdPerHour, resolve) }} is what the last hour's tokens would cost at API prices.`,
    ),
  };
}

/** The breakdown as an alert's message. */
export function threadLoadBreakdownMessage(
  breakdown: ThreadLoadBreakdown,
  resolve: MessageResolver = mSource,
): string {
  const lines = (items: ReadonlyArray<ThreadLoadBreakdownLine>) =>
    items.map((item) => `${item.label}: ${item.value}`).join("\n");
  return [
    breakdown.leftRunningNote,
    breakdown.threads.length > 0 ? lines(breakdown.threads) : null,
    breakdown.processes.length > 0
      ? `${resolve(msg("Top processes"))}\n${lines(breakdown.processes)}`
      : null,
    breakdown.tokens.length > 0
      ? `${resolve(msg("Tokens in the last hour"))}\n${lines(breakdown.tokens)}`
      : null,
    breakdown.costNote,
  ]
    .filter((section) => section !== null)
    .join("\n\n");
}
