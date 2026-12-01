export const COMMAND_WATCH_LIMITS = {
  defaultEveryMs: 60_000,
  minEveryMs: 30_000,
  defaultEndsAfterMs: 24 * 60 * 60_000,
  maxEndsAfterMs: 7 * 24 * 60 * 60_000,
  maxPerThread: 10,
  checkTimeoutMs: 30_000,
  wakeOutputBytes: 4096,
  failuresBeforeWake: 3,
} as const;

export interface CommandWatchCheckState {
  /** sha256 of the output the thread was last woken with; null before the first wake. */
  readonly lastWakeOutputSha256: string | null;
  readonly consecutiveFailures: number;
  /** Whether the current run of failures already woke the thread. */
  readonly failureReported: boolean;
}

export type CommandWatchCheckResult =
  | { readonly type: "output"; readonly output: string; readonly outputSha256: string }
  | { readonly type: "failure"; readonly detail: string };

export type CommandWatchWake =
  | { readonly kind: "output"; readonly output: string }
  | { readonly kind: "failing"; readonly detail: string; readonly failures: number };

/**
 * A check wakes the thread when its output is non-empty and differs from the output of the
 * last wake, and once per run of `failuresBeforeWake` failures in a row. A successful check
 * ends the run, so a watch that recovers and breaks again wakes again.
 */
export const decideCommandWatchCheck = (
  state: CommandWatchCheckState,
  result: CommandWatchCheckResult,
): { readonly state: CommandWatchCheckState; readonly wake: CommandWatchWake | null } => {
  if (result.type === "failure") {
    const failures = state.consecutiveFailures + 1;
    if (failures >= COMMAND_WATCH_LIMITS.failuresBeforeWake && !state.failureReported) {
      return {
        state: { ...state, consecutiveFailures: failures, failureReported: true },
        wake: { kind: "failing", detail: result.detail, failures },
      };
    }
    return { state: { ...state, consecutiveFailures: failures }, wake: null };
  }
  const recovered = { ...state, consecutiveFailures: 0, failureReported: false };
  if (result.output.trim() === "" || result.outputSha256 === state.lastWakeOutputSha256) {
    return { state: recovered, wake: null };
  }
  return {
    state: { ...recovered, lastWakeOutputSha256: result.outputSha256 },
    wake: { kind: "output", output: result.output },
  };
};

const truncateUtf8 = (text: string, maxBytes: number) => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  // Drop a partial trailing character rather than emit a replacement character.
  const cut = bytes.subarray(0, maxBytes).toString("utf8").replace(/�$/u, "");
  return `${cut}\n[output truncated: ${bytes.length} bytes, showing the first ${maxBytes}]`;
};

export const commandWatchWakeMessage = (
  watch: { readonly label: string; readonly command: string },
  wake: CommandWatchWake,
): { readonly text: string; readonly summary: string } =>
  wake.kind === "output"
    ? {
        summary: `Watch "${watch.label}" has new output`,
        text: [
          `Watch "${watch.label}" has new output. Command: \`${watch.command}\``,
          "",
          truncateUtf8(wake.output, COMMAND_WATCH_LIMITS.wakeOutputBytes),
          "",
          "The watch keeps running; unwatch_command stops it.",
        ].join("\n"),
      }
    : {
        summary: `Watch "${watch.label}" is failing`,
        text: [
          `Watch "${watch.label}" failed ${wake.failures} checks in a row. Command: \`${watch.command}\``,
          "",
          truncateUtf8(wake.detail, COMMAND_WATCH_LIMITS.wakeOutputBytes),
          "",
          "It keeps checking and won't report failures again until a check succeeds. Fix the command, or stop it with unwatch_command.",
        ].join("\n"),
      };
