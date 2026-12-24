import type { NextStepOffer, NextStepPill } from "@t3tools/contracts/nextSteps";

export interface NextStepRow {
  /** The model's pills; empty while it works or when it had none. */
  readonly pills: ReadonlyArray<NextStepPill>;
  readonly showSettle: boolean;
  readonly showSnooze: boolean;
  /** The detail of a long-pressed pill whose message still sits unedited in the box. */
  readonly detail: string | null;
}

/**
 * What the row above the message box shows, or null when it is hidden. A long-pressed pill
 * fills the box; the row stays, with that pill's detail, until the user edits or clears it.
 */
export function resolveNextStepRow(input: {
  readonly runEnded: boolean;
  readonly blocked: boolean;
  readonly offer: NonNullable<NextStepOffer> | null;
  readonly draft: string;
  readonly heldPill: NextStepPill | null;
  readonly settled: boolean;
  readonly snoozed: boolean;
}): NextStepRow | null {
  if (!input.runEnded || input.blocked) return null;
  const pills = input.offer?.status === "ready" ? input.offer.pills : [];
  const held =
    input.heldPill !== null &&
    input.draft === input.heldPill.message &&
    pills.some((pill) => pill.message === input.heldPill?.message)
      ? input.heldPill
      : null;
  if (input.draft !== "" && held === null) return null;
  const row = {
    pills,
    showSettle: !input.settled,
    showSnooze: !input.snoozed,
    detail: held?.detail || null,
  };
  return row.pills.length === 0 && !row.showSettle && !row.showSnooze ? null : row;
}
