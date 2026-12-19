import { useSyncExternalStore } from "react";

import { useDeadlinePassed } from "../../lib/clock";
import type { CeoSessionSummary } from "./ceoCardLogic";

export interface CeoWrapUp {
  readonly summary: CeoSessionSummary;
  readonly working: number;
  readonly untilMs: number;
}

// How long the Threads list's CEO button shows the visit's wrap-up instead of its counts.
const WRAP_UP_MS = 15_000;

let current: CeoWrapUp | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const read = () => current;

/**
 * Called as the card view closes after a visit that did something. It reads the clock here, not in
 * the card view, whose callbacks React Compiler checks for impure calls.
 */
export function showCeoWrapUp(summary: CeoSessionSummary, working: number): void {
  current = { summary, working, untilMs: Date.now() + WRAP_UP_MS };
  for (const listener of listeners) listener();
}

/** The last visit's wrap-up while it is fresh, else null. */
export function useCeoWrapUp(): CeoWrapUp | null {
  const wrapUp = useSyncExternalStore(subscribe, read, read);
  const passed = useDeadlinePassed(wrapUp?.untilMs ?? null);
  return wrapUp !== null && !passed ? wrapUp : null;
}
