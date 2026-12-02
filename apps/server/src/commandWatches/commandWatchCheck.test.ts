import { describe, expect, it } from "vite-plus/test";

import {
  COMMAND_WATCH_LIMITS,
  type CommandWatchCheckState,
  commandWatchWakeMessage,
  decideCommandWatchCheck,
} from "./commandWatchCheck.ts";

const fresh: CommandWatchCheckState = {
  lastWakeOutputSha256: null,
  consecutiveFailures: 0,
  failureReported: false,
};
const output = (text: string) => ({
  type: "output" as const,
  output: text,
  outputSha256: `sha:${text}`,
});
const failure = { type: "failure" as const, detail: "Exited with code 1." };

describe("decideCommandWatchCheck", () => {
  it("wakes for the first non-empty output, then only when the output changes", () => {
    const first = decideCommandWatchCheck(fresh, output("reply 1"));
    expect(first.wake).toEqual({ kind: "output", output: "reply 1" });
    expect(decideCommandWatchCheck(first.state, output("reply 1")).wake).toBeNull();
    expect(decideCommandWatchCheck(first.state, output("reply 1\nreply 2")).wake).toEqual({
      kind: "output",
      output: "reply 1\nreply 2",
    });
  });

  it("never wakes for empty or whitespace-only output", () => {
    expect(decideCommandWatchCheck(fresh, output("")).wake).toBeNull();
    expect(decideCommandWatchCheck(fresh, output(" \n\t")).wake).toBeNull();
  });

  it("wakes once after three failures in a row, and again only after a success", () => {
    let state = fresh;
    const wakes: Array<string> = [];
    const step = (result: Parameters<typeof decideCommandWatchCheck>[1]) => {
      const decision = decideCommandWatchCheck(state, result);
      state = decision.state;
      if (decision.wake !== null) wakes.push(decision.wake.kind);
    };
    for (let i = 0; i < 5; i++) step(failure);
    expect(wakes).toEqual(["failing"]);
    step(output(""));
    expect(state.consecutiveFailures).toBe(0);
    for (let i = 0; i < COMMAND_WATCH_LIMITS.failuresBeforeWake; i++) step(failure);
    expect(wakes).toEqual(["failing", "failing"]);
  });

  it("keeps the last woken output through a run of failures", () => {
    const woke = decideCommandWatchCheck(fresh, output("deploy: running")).state;
    const failed = decideCommandWatchCheck(woke, failure).state;
    expect(decideCommandWatchCheck(failed, output("deploy: running")).wake).toBeNull();
  });
});

describe("commandWatchWakeMessage", () => {
  it("names the watch and cuts output to the wake limit", () => {
    const message = commandWatchWakeMessage(
      { label: "Slack: #proj thread", command: "slack-as-me replies --channel C1" },
      { kind: "output", output: "é".repeat(COMMAND_WATCH_LIMITS.wakeOutputBytes) },
    );
    expect(message.summary).toBe('Watch "Slack: #proj thread" has new output');
    expect(message.text).toContain("slack-as-me replies --channel C1");
    expect(message.text).toContain("[output truncated:");
    expect(message.text).not.toContain("�");
    expect(Buffer.byteLength(message.text)).toBeLessThan(
      COMMAND_WATCH_LIMITS.wakeOutputBytes + 600,
    );
  });
});
