import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadLoadEntry } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import { threadListRowAccessibilityLabel } from "./threadList";
import {
  formatThreadLoadCores,
  formatThreadLoadMemory,
  formatThreadLoadSpend,
  threadLoadBreakdown,
  threadLoadBadgeParts,
  threadLoadBreakdownMessage,
  threadLoadParts,
  threadLoadSummary,
} from "./threadLoadPresentation";

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const root = ThreadId.make("b3f0c2d1-5a6e-4f7a-8b9c-0d1e2f3a4b5c");
const titled = ThreadId.make("c4a1d2e3-6b7f-4a8b-9c0d-1e2f3a4b5c6d");
const untitled = ThreadId.make("d5b2e3f4-7c8a-4b9c-0d1e-2f3a4b5c6d7e");

function entry(overrides: Partial<ThreadLoadEntry> = {}): ThreadLoadEntry {
  return {
    threadId: root,
    cpuCores: 2.5,
    memoryBytes: Math.round(9.2 * GB),
    usdPerHour: 31,
    own: { cpuCores: 2.5, memoryBytes: Math.round(9.2 * GB), usdPerHour: 31 },
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    leftRunning: false,
    reasons: ["memory", "spend"],
    children: [],
    topProcesses: [],
    ...overrides,
  };
}

describe("thread load formatting", () => {
  it.each([
    [0, "0.0 cores"],
    [2.5, "2.5 cores"],
    [12, "12.0 cores"],
  ])("cores %s", (cores, expected) => {
    expect(formatThreadLoadCores(cores)).toBe(expected);
  });

  it.each([
    [300 * MB, "300 MB"],
    [1023.6 * MB, "1.0 GB"],
    [9.2 * GB, "9.2 GB"],
    [9.96 * GB, "10 GB"],
    [14.4 * GB, "14 GB"],
  ])("memory %s bytes", (bytes, expected) => {
    expect(formatThreadLoadMemory(bytes)).toBe(expected);
  });

  it.each([
    [0.4, "$0.4/h"],
    [4.2, "$4.2/h"],
    [9.96, "$10/h"],
    [31.4, "$31/h"],
  ])("spend %s", (usd, expected) => {
    expect(formatThreadLoadSpend(usd)).toBe(expected);
  });
});

describe("threadLoadParts", () => {
  it("emphasizes the floors the thread crossed", () => {
    expect(threadLoadSummary(entry())).toBe("2.5 cores · 9.2 GB · $31/h");
    expect(threadLoadParts(entry()).map((part) => [part.kind, part.emphasized])).toEqual([
      ["cpu", false],
      ["memory", true],
      ["spend", true],
    ]);
  });

  it("leads with Left running and drops usage that is zero", () => {
    const parts = threadLoadParts(
      entry({ leftRunning: true, cpuCores: 1.4, usdPerHour: 0, reasons: ["cpu"] }),
    );
    expect(parts.map((part) => [part.text, part.emphasized])).toEqual([
      ["Left running", true],
      ["1.4 cores", true],
      ["9.2 GB", false],
    ]);
  });

  it("keeps a crossed floor even when it reads zero", () => {
    expect(threadLoadSummary(entry({ cpuCores: 0, reasons: ["cpu"] }))).toBe(
      "0.0 cores · 9.2 GB · $31/h",
    );
  });
});

describe("threadLoadBadgeParts", () => {
  const texts = (value: ThreadLoadEntry) => threadLoadBadgeParts(value).map((part) => part.text);

  it("shows only the floors the thread crossed, so the row has room for them", () => {
    expect(texts(entry({ cpuCores: 0.1, memoryBytes: 200 * MB, reasons: ["spend"] }))).toEqual([
      "$31/h",
    ]);
    expect(texts(entry())).toEqual(["9.2 GB", "$31/h"]);
  });

  it("keeps Left running ahead of the crossed floors", () => {
    expect(texts(entry({ leftRunning: true, reasons: ["memory"] }))).toEqual([
      "Left running",
      "9.2 GB",
    ]);
  });

  it("shows every number when the server named no floor", () => {
    expect(texts(entry({ leftRunning: true, usdPerHour: 0, reasons: [] }))).toEqual([
      "Left running",
      "2.5 cores",
      "9.2 GB",
    ]);
  });
});

describe("threadLoadBreakdown", () => {
  const family = entry({
    own: { cpuCores: 0.5, memoryBytes: 2 * GB, usdPerHour: 12 },
    children: [
      { threadId: titled, cpuCores: 1.5, memoryBytes: 5 * GB, usdPerHour: 15 },
      { threadId: untitled, cpuCores: 0.5, memoryBytes: 800 * MB, usdPerHour: 4.2 },
    ],
    topProcesses: [
      {
        name: "pnpm",
        threadId: titled,
        cpuCores: 1.2,
        memoryBytes: 3 * GB,
        leftRunning: true,
      },
      { name: "node", threadId: root, cpuCores: 0.3, memoryBytes: 600 * MB, leftRunning: false },
    ],
    tokens: { input: 1_200, cacheRead: 4_100_000, cacheWrite: 300_000, output: 45_000 },
  });
  const titleOf = (threadId: ThreadId) => (threadId === titled ? "Fix the sidebar" : null);

  it("splits the root from its children, naming children by title or a short id", () => {
    const breakdown = threadLoadBreakdown(family, titleOf);
    expect(breakdown.threads).toEqual([
      { label: "This thread", value: "0.5 cores · 2.0 GB · $12/h" },
      { label: "Fix the sidebar", value: "1.5 cores · 5.0 GB · $15/h" },
      { label: "d5b2e3f4", value: "0.5 cores · 800 MB · $4.2/h" },
    ]);
    expect(breakdown.processes).toEqual([
      { label: "pnpm", value: "1.2 cores · 3.0 GB · left running" },
      { label: "node", value: "0.3 cores · 600 MB" },
    ]);
    expect(breakdown.tokens).toEqual([
      { label: "Input", value: "1.20K" },
      { label: "Cache read", value: "4.10M" },
      { label: "Cache write", value: "300K" },
      { label: "Output", value: "45K" },
    ]);
  });

  it("reads as an alert message, leaving out empty sections", () => {
    expect(threadLoadBreakdownMessage(threadLoadBreakdown(family, titleOf))).toBe(
      [
        "This thread: 0.5 cores · 2.0 GB · $12/h",
        "Fix the sidebar: 1.5 cores · 5.0 GB · $15/h",
        "d5b2e3f4: 0.5 cores · 800 MB · $4.2/h",
        "",
        "Top processes",
        "pnpm: 1.2 cores · 3.0 GB · left running",
        "node: 0.3 cores · 600 MB",
        "",
        "Tokens in the last hour",
        "Input: 1.20K",
        "Cache read: 4.10M",
        "Cache write: 300K",
        "Output: 45K",
        "",
        "$31/h is what the last hour's tokens would cost at API prices.",
      ].join("\n"),
    );
    expect(
      threadLoadBreakdownMessage(
        threadLoadBreakdown(entry({ leftRunning: true, usdPerHour: 0 }), titleOf),
      ),
    ).toBe(
      [
        "No agent is working, but processes this thread started are still running.",
        "",
        "$0.0/h is what the last hour's tokens would cost at API prices.",
      ].join("\n"),
    );
  });
});

describe("thread row accessibility label", () => {
  it("reads the load after the provider, with spend spoken per hour", () => {
    expect(
      threadListRowAccessibilityLabel({
        title: "Fix the sidebar",
        variant: "card",
        woke: false,
        statusLabel: "Working",
        timeLabel: "3m",
        snoozeWakeLabel: undefined,
        providerNameLabel: "Codex",
        load: entry({ leftRunning: true }),
        hasQueuedMessages: false,
        regeneratingTitle: false,
      }),
    ).toBe("Fix the sidebar, Working, Codex, Left running, 2.5 cores, 9.2 GB, $31 per hour");
  });
});
