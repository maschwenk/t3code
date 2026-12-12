import { RegistryContext, useAtomMount } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import { type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { use } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useThreadHtmlPreviewTheme } from "../../hooks/useHtmlRenderTheme";
import { isDocumentViewed, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useUiStateStore } from "../../uiStateStore";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { CountsAsVisitContext } from "./backgroundThread";

const documentViewedAtom = Atom.make((get) => {
  get.addFinalizer(subscribeDocumentActivity(() => get.setSelf(isDocumentViewed())));
  return isDocumentViewed();
}).pipe(Atom.withLabel("document-viewed"));

const visitTracking = {
  threadShellAtom: environmentThreadShells.threadShellAtom,
  sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
  visit: threadEnvironment.visit,
  markLocalVisit: (ref: ScopedThreadRef, visitedAt: string) =>
    useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt),
};

const threadVisitTracker = createThreadVisitTracker({
  ...visitTracking,
  viewingAtom: documentViewedAtom,
});

// Dealing with a thread counts whether or not the window is in front, as when the voice answers.
const dealtWithTracker = createThreadVisitTracker(visitTracking);

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams. The tracker subscribes to
// it outside React, so ChatView keeps reading the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  const countsAsVisit = use(CountsAsVisitContext);
  useAtomMount(threadVisitTracker(countsAsVisit ? props.threadRef : null));
  useThreadHtmlPreviewTheme(props.threadRef);
  return null;
}

/** Records a visit to a thread the user dealt with from a view that moves on from it at once. */
export function useRecordThreadVisit(): (threadRef: ScopedThreadRef) => void {
  const registry = use(RegistryContext);
  // The tracker sends the open and visit as it mounts, and the call outlives the mount.
  return (threadRef) => registry.mount(dealtWithTracker(threadRef))();
}
