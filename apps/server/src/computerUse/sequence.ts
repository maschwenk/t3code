import type {
  ComputerStep,
  ComputerUseError,
  ElementTarget,
  SnapshotOptions,
  WorkerResponse,
} from "./protocol.ts";

const SEQUENCE_MIN_BUTTONS = 2;
const SEQUENCE_MAX_BUTTONS = 8;
export const SEQUENCE_VIEW: SnapshotOptions = {
  offset: 0,
  limit: 1000,
  includeOffscreen: false,
};
export const SEQUENCE_WAIT_MS = 2_000;
// One first read, seven transitions of up to seven reads each, eight presses
// and a final view all fit in the native worker’s 64-request session.
export const SEQUENCE_POLL_MS = [100, 200, 300, 400, 500, 500] as const;

export type SequenceInput = {
  readonly buttons: readonly string[];
  readonly deny?: readonly string[];
};

export type SequenceStopReason =
  | "unauthorized"
  | "app_changed"
  | "truncated"
  | "denied"
  | "ambiguous"
  | "disabled"
  | "not_visible"
  | "unsupported_action"
  | "stale"
  | "missing"
  | "snapshot_failed"
  | "action_failed";

export type SequenceClick = {
  readonly index: number;
  readonly button: string;
  readonly via: NonNullable<Extract<WorkerResponse, { ok: true }>["via"]>;
};

export type SequenceFailure = {
  readonly index: number;
  readonly button: string;
  readonly reason: SequenceStopReason;
  readonly clickAttempted: boolean;
  readonly code: ComputerUseError["code"];
  readonly message: string;
};

export type SequenceOutcome = {
  readonly status: "completed" | "stopped";
  readonly buttons: readonly string[];
  readonly clicked: readonly SequenceClick[];
  readonly remaining: readonly string[];
  readonly elapsedMs: number;
  readonly stopped?: SequenceFailure;
};

export type SequenceTargetMatch =
  | { readonly ok: true; readonly target: ElementTarget }
  | {
      readonly ok: false;
      readonly reason:
        | "denied"
        | "missing"
        | "ambiguous"
        | "not_visible"
        | "disabled"
        | "unsupported_action";
      readonly message: string;
    };

const SEQUENCE_ALLOWED_KEYS = new Set(["action", "buttons", "deny"]);
const MAX_BUTTON_NAME_LENGTH = 500;

function isDeniedButton(name: string, deny: readonly string[] | undefined): boolean {
  if (!deny?.length) return false;
  const lower = name.toLowerCase();
  return deny.some((entry) => lower.includes(entry.toLowerCase()));
}

export function hasVisibleSequenceButton(
  elements: readonly ElementTarget[],
  name: string,
): boolean {
  return elements.some(
    (element) =>
      element.role === "button" && element.name === name && !element.states.includes("offscreen"),
  );
}

/**
 * Matches one exact visible enabled button listing press. Any duplicate button
 * with the same exact name is rejected as ambiguous even if disabled or offscreen.
 */
export function matchSequenceButton(
  elements: readonly ElementTarget[],
  name: string,
  deny?: readonly string[],
): SequenceTargetMatch {
  if (isDeniedButton(name, deny)) {
    return {
      ok: false,
      reason: "denied",
      message: `Button ${JSON.stringify(name)} matches deny list.`,
    };
  }
  const matches = elements.filter((element) => element.role === "button" && element.name === name);
  if (matches.length === 0) {
    return {
      ok: false,
      reason: "missing",
      message: `No button named ${JSON.stringify(name)} was found.`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: "ambiguous",
      message: `Found ${matches.length} buttons named ${JSON.stringify(name)}.`,
    };
  }
  const target = matches[0]!;
  if (target.states.includes("offscreen")) {
    return {
      ok: false,
      reason: "not_visible",
      message: `Button ${JSON.stringify(name)} is offscreen.`,
    };
  }
  if (!target.enabled) {
    return {
      ok: false,
      reason: "disabled",
      message: `Button ${JSON.stringify(name)} is disabled.`,
    };
  }
  if (!target.actions.includes("press")) {
    return {
      ok: false,
      reason: "unsupported_action",
      message: `Button ${JSON.stringify(name)} does not support press.`,
    };
  }
  return { ok: true, target };
}

export function planSequenceStep(
  elements: readonly ElementTarget[],
  step: ComputerStep,
): { readonly sequence: SequenceInput } | ComputerUseError["code"] {
  for (const [key, value] of Object.entries(step)) {
    if (value !== undefined && !SEQUENCE_ALLOWED_KEYS.has(key)) return "invalid_input";
  }
  const buttons = step.buttons;
  if (!buttons || buttons.length < SEQUENCE_MIN_BUTTONS || buttons.length > SEQUENCE_MAX_BUTTONS)
    return "invalid_input";
  const seen = new Set<string>();
  for (const button of buttons) {
    if (button.trim().length === 0 || button.length > MAX_BUTTON_NAME_LENGTH || seen.has(button))
      return "invalid_input";
    seen.add(button);
  }
  if (step.deny?.some((entry) => entry.trim().length === 0)) return "invalid_input";
  const first = matchSequenceButton(elements, buttons[0]!, step.deny);
  if (!first.ok) {
    if (first.reason === "denied") return "invalid_input";
    if (first.reason === "unsupported_action") return "unsupported_action";
    return "invalid_ref";
  }
  if (buttons.slice(1).some((button) => isDeniedButton(button, step.deny))) return "invalid_input";
  return {
    sequence: {
      buttons,
      ...(step.deny?.length ? { deny: step.deny } : {}),
    },
  };
}
