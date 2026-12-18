import type { FactoryView } from "@t3tools/client-runtime/state/factory";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { MessageSquareWarningIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { groupFriction } from "./factoryBoard.logic";
import { FRICTION_CATEGORY_LABELS } from "./factoryLabels";

/** What slowed agents down, newest first, with repeats folded into one row. */
export function FactoryComplaints(props: {
  readonly environmentId: EnvironmentId;
  readonly view: FactoryView;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const groups = groupFriction(props.view.friction);
  if (groups.length === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <MessageSquareWarningIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>No complaints yet</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Any agent can report what slowed it down. Reports show up here, newest first.</T>
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label={gt`Complaints`}>
      {groups.map((group) => {
        const [latest, ...older] = group.reports;
        if (latest === undefined) return null;
        const count = group.reports.length;
        const models = [
          ...new Set(
            group.reports.flatMap((report) => (report.model === null ? [] : [report.model])),
          ),
        ];
        const project =
          latest.factoryProjectId === null
            ? undefined
            : props.view.projects.get(latest.factoryProjectId);
        const task =
          latest.factoryTaskId === null ? undefined : props.view.tasks.get(latest.factoryTaskId);
        return (
          <li
            key={group.key}
            className="flex flex-col gap-1 rounded-lg px-2 py-2 hover:bg-accent/50"
            data-friction-count={count}
          >
            <p className="text-sm text-foreground">{latest.description}</p>
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
              {count > 1 ? (
                <Badge variant="warning">
                  {gt`${plural({ count }, { one: part`${{ count }} report`, other: part`${{ count }} reports` })}`}
                </Badge>
              ) : null}
              {latest.category === null ? null : (
                <Badge variant="outline">
                  {resolve(FRICTION_CATEGORY_LABELS[latest.category])}
                </Badge>
              )}
              <span>{formatRelativeTimeLabel(latest.reportedAt, nowMs, resolve)}</span>
              {models.length === 0 ? null : <span className="font-mono">{models.join(", ")}</span>}
              {project === undefined ? null : (
                <span className="max-w-80 truncate">
                  {task === undefined ? project.title : `${project.title} › ${task.title}`}
                </span>
              )}
              {latest.threadId === null ? null : (
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId: props.environmentId, threadId: latest.threadId }}
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  {older.length === 0 ? <T>Open thread</T> : <T>Open the latest thread</T>}
                </Link>
              )}
            </p>
          </li>
        );
      })}
    </ul>
  );
}
