import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { useOpenThreadFamily } from "../ThreadRouteView";

/**
 * The current card's thread beside it: the same chat as anywhere, opened at its last reply, so the
 * details are a glance away. Its diffs and shell commands open the full thread view.
 */
export function CeoThreadPane(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenFull: () => void;
}) {
  const gt = useGT();
  const shell = useQuietThreadShell(props.threadRef);
  const snapshotLoaded = useEnvironmentShellHasSnapshot(props.threadRef.environmentId);
  // An older settled thread is left out of the shell until something asks for it.
  useOpenThreadFamily(props.threadRef, snapshotLoaded && shell === null);
  const panel: SideChatParentPanel = {
    hostRef: props.threadRef,
    openToolDiff: props.onOpenFull,
    runShellCommand: props.onOpenFull,
  };
  if (shell === null) {
    return (
      <p className="p-4 text-xs text-muted-foreground" role="status">
        {gt`Loading the thread…`}
      </p>
    );
  }
  return (
    // The attribute is how the embedded chat knows the keyboard is meant for it.
    <div data-side-chat-pane className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* A background thread keeps its own digit shortcuts off, so 1 to 4 answer the card. */}
      <BackgroundThreadContext value>
        <ComposerHandleContext value={null}>
          <ChatView
            environmentId={props.threadRef.environmentId}
            threadId={props.threadRef.threadId}
            routeKind="server"
            embedded={panel}
          />
        </ComposerHandleContext>
      </BackgroundThreadContext>
    </div>
  );
}
