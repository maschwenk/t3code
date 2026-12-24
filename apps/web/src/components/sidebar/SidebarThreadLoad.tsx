import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  formatThreadLoadCores,
  formatThreadLoadMemory,
  formatThreadLoadUsd,
} from "@t3tools/client-runtime/thread-load-format";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ThreadLoadChild,
  type ThreadLoadEntry,
  type ThreadLoadProcess,
  type ThreadLoadReason,
  type ThreadLoadUsage,
  threadLoadEntry,
} from "@t3tools/contracts/resourceTelemetry";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type GT = ReturnType<typeof useGT>;

/**
 * The row's entry while its machine is connected. Rows under every floor select null on each
 * sample and skip rendering; the projection keeps unchanged entries, so steady rows skip too.
 */
export function useSidebarThreadLoad(environmentId: EnvironmentId, threadId: ThreadId) {
  return useAtomValue(environmentPresentations.presentationsAtom, (presentations) => {
    const presentation = presentations.get(environmentId);
    // A disconnected machine's last sample is stale, not current use.
    return presentation?.connection.phase === "connected"
      ? threadLoadEntry(presentation.serverConfig?.threadLoad, threadId)
      : null;
  });
}

function usageParts(gt: GT, usage: ThreadLoadUsage) {
  const parts: ReadonlyArray<{ readonly reason: ThreadLoadReason; readonly text: string }> = [
    { reason: "cpu", text: gt`${{ cores: formatThreadLoadCores(usage.cpuCores) }} cores` },
    { reason: "memory", text: formatThreadLoadMemory(usage.memoryBytes) },
    {
      reason: "spend",
      text: gt({ context: "cost per hour, abbreviated" })`${{
        cost: formatThreadLoadUsd(usage.usdPerHour),
      }}/h`,
    },
  ];
  return parts;
}

/**
 * The parts of a thread's CPU, memory and spend that are over a floor, in warning color. The
 * rest, and what makes them up, is in the hover breakdown: a sidebar line has no room for it.
 */
export function SidebarThreadLoadBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: ThreadLoadEntry;
  readonly className?: string;
}) {
  const gt = useGT();
  const { entry } = props;
  const over = (reason: ThreadLoadReason) => entry.reasons.includes(reason);
  const parts = usageParts(gt, entry);
  const shown = entry.reasons.length > 0 ? parts.filter((part) => over(part.reason)) : parts;
  const cores = formatThreadLoadCores(entry.cpuCores);
  const memory = formatThreadLoadMemory(entry.memoryBytes);
  const cost = formatThreadLoadUsd(entry.usdPerHour);
  const label = entry.leftRunning
    ? gt`Left running: ${{ cores }} cores, ${{ memory }} of memory, ${{ cost }} an hour at API prices`
    : gt`${{ cores }} cores, ${{ memory }} of memory, ${{ cost }} an hour at API prices`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          data-testid={`sidebar-thread-load-${entry.threadId}`}
          className={cn("truncate text-xs tabular-nums", props.className)}
        />
      }
      side="right"
      align="start"
      sideOffset={0}
      variant="glass"
      className="w-80 max-w-[calc(100vw-2rem)] text-left"
      label={<ThreadLoadBreakdown environmentId={props.environmentId} entry={entry} />}
    >
      {entry.leftRunning ? (
        <span className="font-medium text-warning-foreground">
          <T>Left running</T>
        </span>
      ) : null}
      {shown.map((part, index) => (
        <span key={part.reason}>
          {index > 0 || entry.leftRunning ? (
            <span className="text-muted-foreground"> · </span>
          ) : null}
          <span className={over(part.reason) ? "text-warning-foreground" : "text-muted-foreground"}>
            {part.text}
          </span>
        </span>
      ))}
    </SharedTooltipTrigger>
  );
}

const BREAKDOWN_GRID_CLASS_NAME =
  "grid grid-cols-[minmax(0,1fr)_repeat(3,auto)] items-baseline gap-x-3 gap-y-0.5 tabular-nums";

function BreakdownSection(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="font-medium text-muted-foreground">{props.title}</h3>
      <div className={BREAKDOWN_GRID_CLASS_NAME}>{props.children}</div>
    </section>
  );
}

function UsageCells(props: { readonly name: string; readonly usage: ThreadLoadUsage }) {
  const gt = useGT();
  return (
    <>
      <span className="truncate">{props.name}</span>
      {usageParts(gt, props.usage).map((part) => (
        <span key={part.reason} className="text-right">
          {part.text}
        </span>
      ))}
    </>
  );
}

function ChildUsageCells(props: {
  readonly environmentId: EnvironmentId;
  readonly child: ThreadLoadChild;
}) {
  // Idle children are often left out of the shell, so a short id stands in for their title.
  const title = useQuietThreadShell(
    scopeThreadRef(props.environmentId, props.child.threadId),
  )?.title;
  return <UsageCells name={title ?? props.child.threadId.slice(0, 8)} usage={props.child} />;
}

function ProcessCells(props: { readonly process: ThreadLoadProcess }) {
  const gt = useGT();
  const { process } = props;
  return (
    <>
      <span className="truncate font-mono">{process.name}</span>
      <span className="text-right">
        {gt`${{ cores: formatThreadLoadCores(process.cpuCores) }} cores`}
      </span>
      <span className="text-right">{formatThreadLoadMemory(process.memoryBytes)}</span>
      <span className="text-warning-foreground">
        {process.leftRunning ? <T>Left running</T> : null}
      </span>
    </>
  );
}

function ThreadLoadBreakdown(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: ThreadLoadEntry;
}) {
  const gt = useGT();
  const { entry } = props;
  const tokens = [
    {
      key: "input",
      label: gt({ context: "input tokens" })`Input`,
      count: entry.tokens.input,
    },
    { key: "cacheRead", label: gt`Cache read`, count: entry.tokens.cacheRead },
    { key: "cacheWrite", label: gt`Cache write`, count: entry.tokens.cacheWrite },
    {
      key: "output",
      label: gt({ context: "output tokens" })`Output`,
      count: entry.tokens.output,
    },
  ];
  return (
    <div className="flex flex-col gap-2.5 py-1" data-testid="sidebar-thread-load-breakdown">
      {/* The row shows only what is over a floor; the card shows all three. */}
      <p className="font-medium tabular-nums">
        {usageParts(gt, entry).map((part, index) => (
          <span key={part.reason}>
            {index > 0 ? <span className="text-muted-foreground"> · </span> : null}
            <span
              className={
                entry.reasons.includes(part.reason) ? "text-warning-foreground" : undefined
              }
            >
              {part.text}
            </span>
          </span>
        ))}
      </p>
      {entry.leftRunning ? (
        <p className="text-warning-foreground">
          <T>No agent is working, but processes it started are still running.</T>
        </p>
      ) : null}
      {entry.children.length > 0 ? (
        <BreakdownSection title={gt`By thread`}>
          <UsageCells name={gt`This thread`} usage={entry.own} />
          {entry.children.map((child) => (
            <ChildUsageCells
              key={child.threadId}
              environmentId={props.environmentId}
              child={child}
            />
          ))}
        </BreakdownSection>
      ) : null}
      {entry.topProcesses.length > 0 ? (
        <BreakdownSection title={gt`Top processes`}>
          {entry.topProcesses.map((process, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- two processes of one thread can share a name
            <ProcessCells key={`${process.threadId}:${process.name}:${index}`} process={process} />
          ))}
        </BreakdownSection>
      ) : null}
      <section className="flex flex-col gap-1">
        <h3 className="font-medium text-muted-foreground">
          <T>Tokens in the last hour</T>
        </h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 tabular-nums">
          {tokens.map((token) => (
            <div key={token.key} className="contents">
              <dt className="text-muted-foreground">{token.label}</dt>
              <dd>{formatTokens(token.count)}</dd>
            </div>
          ))}
        </dl>
      </section>
      <p className="text-muted-foreground">
        <T>Spend is what these tokens would cost at API prices.</T>
      </p>
    </div>
  );
}
