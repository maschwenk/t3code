import { EyeIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import type { CommandWatchSummary } from "@t3tools/contracts/commandWatch";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { cn } from "../../lib/utils";
import { ScheduledRelativeLabel } from "../settings/ScheduledRelativeLabel";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

/** Commands the agent asked T3 to rerun for this thread (watch_command); a change wakes it. */
export function ThreadCommandWatchesPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const watchesQuery = useEnvironmentQuery(
    serverEnvironment.commandWatchesLive({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
  );
  const gt = useGT();
  const watches = watchesQuery.data?.watches ?? [];
  if (watches.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-command-watches-heading"
      title={gt`Watching`}
      data-thread-command-watches-panel
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
        {watches.map((watch) => (
          <CommandWatchRow key={watch.id} watch={watch} />
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}

function CommandWatchRow({ watch }: { readonly watch: CommandWatchSummary }) {
  const failing = watch.lastError !== null;
  return (
    <li
      className={cn(
        "group flex items-center rounded-lg py-1.5",
        THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
      )}
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <EyeIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span
          className={cn(
            "absolute -right-1 -top-1 size-1.5 rounded-full",
            failing ? "bg-destructive" : "bg-success",
          )}
          aria-hidden
        />
      </span>
      <Tooltip>
        <TooltipTrigger render={<div className="min-w-0 flex-1" />}>
          <span className="block truncate text-sm font-medium text-foreground/80">
            <T>
              Watching: <Var>{watch.label}</Var>
            </T>
          </span>
          <p className="truncate text-2xs text-muted-foreground">
            {failing ? (
              <T>
                Failing · next check <ScheduledRelativeLabel value={watch.nextCheckAt} /> · ends{" "}
                <ScheduledRelativeLabel value={watch.endsAt} />
              </T>
            ) : (
              <T>
                Next check <ScheduledRelativeLabel value={watch.nextCheckAt} /> · ends{" "}
                <ScheduledRelativeLabel value={watch.endsAt} />
              </T>
            )}
          </p>
        </TooltipTrigger>
        <TooltipPopup side="left">
          <p className="font-medium">{watch.label}</p>
          <p className="font-mono text-muted-foreground">{watch.command}</p>
          {failing ? <p className="text-destructive">{watch.lastError}</p> : null}
        </TooltipPopup>
      </Tooltip>
    </li>
  );
}
