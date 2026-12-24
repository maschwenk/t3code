import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon } from "lucide-react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { Button } from "../ui/button";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { useOpenThreadFamily } from "../ThreadRouteView";

interface ThreadPaneProps {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenFull: () => void;
}

export function CeoThreadPane(
  props: ThreadPaneProps & {
    readonly title: string;
    readonly onClose: () => void;
  },
) {
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <SheetPopup className="w-full max-w-5xl" showCloseButton={false}>
        <div className="flex shrink-0 items-center gap-3 border-b px-3 py-2">
          <Button variant="ghost" size="sm" onClick={props.onClose}>
            <ArrowLeftIcon aria-hidden />
            <T>Back to decision</T>
          </Button>
          <SheetTitle className="min-w-0 flex-1 max-sm:sr-only">
            <span className="block truncate">{props.title}</span>
          </SheetTitle>
          <Button className="ms-auto" variant="ghost-muted" size="sm" onClick={props.onOpenFull}>
            <T>Open thread</T>
            <ExternalLinkIcon aria-hidden />
          </Button>
        </div>
        <ThreadContent threadRef={props.threadRef} onOpenFull={props.onOpenFull} />
      </SheetPopup>
    </Sheet>
  );
}

function ThreadContent(props: ThreadPaneProps) {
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
