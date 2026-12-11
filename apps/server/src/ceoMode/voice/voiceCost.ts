/**
 * What an open voice session costs: $0.05 a minute, billed by the second whether anyone talks or
 * not (measured: billed seconds matched wall-clock seconds within 2 s per session).
 */
const VOICE_USD_PER_SECOND = 0.05 / 60;

/** Hang up this many seconds before the cap, for the close itself and rounding. */
const CLOSE_ALLOWANCE_SECONDS = 3;

export const voiceCostUsd = (seconds: number) => seconds * VOICE_USD_PER_SECOND;

/** The seconds a cap buys; shown as today's use when it cannot be read, since that counts as spent. */
export const capSeconds = (capUsd: number) => capUsd / VOICE_USD_PER_SECOND;

/** Rounded to the cent, for display. */
export const roundUsd = (usd: number) => Math.round(usd * 100) / 100;

export interface VoiceSpend {
  /** Seconds billed today by sessions that already closed. */
  readonly closedSeconds: number;
  /** Seconds the open sessions have used so far. */
  readonly openSeconds: number;
  readonly capUsd: number;
}

const spentSeconds = (spend: VoiceSpend) => spend.closedSeconds + spend.openSeconds;

/** Seconds of voice left today before the cap. */
export function secondsLeftToday(spend: VoiceSpend): number {
  return Math.max(0, spend.capUsd / VOICE_USD_PER_SECOND - spentSeconds(spend));
}

/** Whether voice must stop now: what is spent, plus a close, reaches the cap. */
export function capReached(spend: VoiceSpend): boolean {
  return secondsLeftToday(spend) <= CLOSE_ALLOWANCE_SECONDS;
}

/**
 * An open session's seconds so far. The endpoint reports billed seconds only every 15 s or so,
 * and bills wall-clock time, so the clock fills the gaps.
 */
export function openSessionSeconds(input: {
  readonly startedAtMs: number;
  readonly nowMs: number;
  readonly reportedSeconds: number;
}): number {
  return Math.max(input.reportedSeconds, Math.max(0, input.nowMs - input.startedAtMs) / 1_000);
}
