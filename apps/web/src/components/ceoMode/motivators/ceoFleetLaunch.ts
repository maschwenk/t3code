import type { ThreadId } from "@t3tools/contracts/baseSchemas";

export interface CeoFleetLaunchInput {
  readonly threadId: ThreadId;
  /** The thread's title, shown on the card as it flies. */
  readonly title: string;
  /** The answered card: its element, or its rect in viewport pixels. Without one it rises from the bottom. */
  readonly from?: Element | DOMRectReadOnly | null;
}

export interface CeoFleetLaunch {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly launchedAtMs: number;
  readonly from: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null;
}

const listeners = new Set<(launch: CeoFleetLaunch) => void>();

/**
 * Sends an answered card up into the fleet strip. Call it as the card leaves, for answers that give
 * the thread work: an option with a message, a choice, or a reply. The card lands as a waiting dot
 * that lights up when the thread starts; an undo, a refused action or 45 seconds without a start
 * remove it.
 */
export function launchCardIntoFleet(input: CeoFleetLaunchInput): void {
  const rect = input.from instanceof Element ? input.from.getBoundingClientRect() : input.from;
  // A hidden or unmeasured card has no size to fly from, so it rises from the bottom instead.
  const sized = rect !== null && rect !== undefined && rect.width > 0 && rect.height > 0;
  const launch: CeoFleetLaunch = {
    threadId: input.threadId,
    title: input.title,
    launchedAtMs: Date.now(),
    from: sized ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
  };
  for (const listener of listeners) listener(launch);
}

export function onCeoFleetLaunch(listener: (launch: CeoFleetLaunch) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
