import type { ThreadId } from "@t3tools/contracts";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";

import { isDocumentViewed, subscribeDocumentActivity } from "../../lib/documentActivity";
import { CountsAsVisitContext } from "../chat/backgroundThread";

/** How long a card stays in front of the user before its thread counts as visited. */
export const CEO_VISIT_DWELL_MS = 5_000;

/**
 * The thread beside a card counts as visited only once the card has been in front of the user for
 * `CEO_VISIT_DWELL_MS`, so skipping through cards leaves their threads' Finished and Failed marks.
 * Answering a card or opening its thread counts at once, from where that happens.
 */
export function CeoVisitAfterDwell(props: {
  readonly threadId: ThreadId;
  readonly children: ReactNode;
}) {
  const viewed = useSyncExternalStore(subscribeDocumentActivity, isDocumentViewed);
  const [dwelledOn, setDwelledOn] = useState<ThreadId | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer: the card counts as looked at once it has stayed in front for the dwell, timed only while the window is in front
  useEffect(() => {
    if (!viewed) return;
    const timer = window.setTimeout(() => setDwelledOn(props.threadId), CEO_VISIT_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [props.threadId, viewed]);
  return (
    <CountsAsVisitContext value={dwelledOn === props.threadId}>
      {props.children}
    </CountsAsVisitContext>
  );
}
