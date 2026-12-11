import type { ThreadId } from "@t3tools/contracts";

export interface CeoFleetLaunchRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CeoFleetLaunch {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly launchedAtMs: number;
  readonly from: CeoFleetLaunchRect | null;
}

const listeners = new Set<(launch: CeoFleetLaunch) => void>();

/**
 * Sends an answered card up into the fleet strip. Call it as the card leaves, for answers that give
 * the thread work: an option with a message, a choice, or a reply. `from` is the card in window
 * coordinates, as `measureInWindow` reports it. The card lands as a waiting dot that lights up
 * when the thread starts; an undo, a refused action or 45 seconds without a start remove it.
 */
export function launchCardIntoFleet(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly from?: CeoFleetLaunchRect | null;
}): void {
  const launch: CeoFleetLaunch = {
    threadId: input.threadId,
    title: input.title,
    launchedAtMs: Date.now(),
    from: input.from ?? null,
  };
  for (const listener of listeners) listener(launch);
}

export function onCeoFleetLaunch(listener: (launch: CeoFleetLaunch) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
