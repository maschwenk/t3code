import type { FactoryView } from "@t3tools/client-runtime/state/factory";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  EnvironmentId,
  FactoryProject,
  FactoryProjectAction,
  FactoryProjectId,
  FactoryTask,
  FactoryTaskAction,
  FactoryTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { MiddleTruncate } from "../ui/middle-truncate";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import {
  factoryProjectActions,
  factoryTaskActions,
  factoryTaskChecks,
  factoryTaskReview,
  factoryTaskStateCounts,
  httpUrlOrNull,
} from "./factoryBoard.logic";
import {
  FACTORY_MERGE_MODE_LABELS,
  FACTORY_PROJECT_STATE_LABELS,
  FACTORY_TASK_KIND_LABELS,
  FACTORY_TASK_STATE_LABELS,
} from "./factoryLabels";
import { FactoryTaskHistory } from "./FactoryTaskHistory";
import type { FactoryTargetProject } from "./FactoryStartProjectDialog";

const isEnded = (project: FactoryProject) =>
  project.state === "done" || project.state === "cancelled";

/** Live projects first, newest first; finished ones after, folded. */
export function FactoryProjectList(props: {
  readonly environmentId: EnvironmentId;
  readonly view: FactoryView;
  readonly targetProjects: ReadonlyArray<FactoryTargetProject>;
  readonly onProjectAction: (projectId: FactoryProjectId, action: FactoryProjectAction) => void;
  readonly onTaskAction: (taskId: FactoryTaskId, action: FactoryTaskAction) => void;
}) {
  const [toggled, setToggled] = useState<ReadonlySet<FactoryProjectId>>(new Set());
  const projects = [...props.view.projects.values()].sort(
    (a, b) => Number(isEnded(a)) - Number(isEnded(b)) || b.createdAt.localeCompare(a.createdAt),
  );
  const tasksByProject = new Map<FactoryProjectId, FactoryTask[]>();
  for (const task of props.view.tasks.values()) {
    const list = tasksByProject.get(task.projectId);
    if (list === undefined) tasksByProject.set(task.projectId, [task]);
    else list.push(task);
  }
  return (
    <div className="flex flex-col gap-6">
      {projects.map((project) => (
        <FactoryProjectSection
          key={project.id}
          environmentId={props.environmentId}
          project={project}
          tasks={(tasksByProject.get(project.id) ?? []).sort((a, b) => a.ordinal - b.ordinal)}
          targetTitle={
            props.targetProjects.find((target) => target.id === project.projectId)?.title ?? null
          }
          open={isEnded(project) === toggled.has(project.id)}
          onToggle={() => {
            const next = new Set(toggled);
            if (!next.delete(project.id)) next.add(project.id);
            setToggled(next);
          }}
          onProjectAction={props.onProjectAction}
          onTaskAction={props.onTaskAction}
        />
      ))}
    </div>
  );
}

function ThreadLink(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <Button
      size="xs"
      variant="ghost"
      aria-label={props.label}
      render={
        <Link
          to="/$environmentId/$threadId"
          params={{ environmentId: props.environmentId, threadId: props.threadId }}
        />
      }
    >
      <MessageSquareIcon className="size-3.5" />
      {props.children}
    </Button>
  );
}

function FactoryProjectSection(props: {
  readonly environmentId: EnvironmentId;
  readonly project: FactoryProject;
  readonly tasks: ReadonlyArray<FactoryTask>;
  readonly targetTitle: string | null;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onProjectAction: (projectId: FactoryProjectId, action: FactoryProjectAction) => void;
  readonly onTaskAction: (taskId: FactoryTaskId, action: FactoryTaskAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { project } = props;
  const documentUrl =
    project.document.kind === "url" ? httpUrlOrNull(project.document.location) : null;
  const counts = factoryTaskStateCounts(props.tasks);
  const actions = factoryProjectActions(project.state);
  return (
    <section className="flex flex-col gap-2" aria-label={project.title}>
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          className="flex min-w-0 items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          aria-expanded={props.open}
          onClick={props.onToggle}
        >
          {props.open ? (
            <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
          )}
          <h2 className="truncate text-sm font-medium text-foreground">{project.title}</h2>
        </button>
        <Badge variant={project.state === "awaiting_split_approval" ? "warning" : "outline"}>
          {m(FACTORY_PROJECT_STATE_LABELS[project.state])}
        </Badge>
        <div className="min-w-0 flex-1" />
        {project.leadThreadId === null ? null : (
          <ThreadLink
            environmentId={props.environmentId}
            threadId={project.leadThreadId}
            label={gt`Open the lead's thread for ${{ project: project.title }}`}
          >
            <T context="button, opens the factory project's lead thread">Lead</T>
          </ThreadLink>
        )}
        {actions.length === 0 ? null : (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Actions for ${{ project: project.title }}`}
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              {actions.map((action) => (
                <MenuItem key={action} onClick={() => props.onProjectAction(project.id, action)}>
                  {action === "pause" ? (
                    <>
                      <PauseIcon />
                      {gt({ context: "verb, pauses a factory project" })`Pause`}
                    </>
                  ) : action === "resume" ? (
                    <>
                      <PlayIcon />
                      {gt({ context: "verb, resumes a factory project" })`Resume`}
                    </>
                  ) : action === "cancel" ? (
                    <>
                      <XIcon />
                      {gt`Cancel project`}
                    </>
                  ) : (
                    <>
                      <RotateCcwIcon />
                      {gt`Reopen project`}
                    </>
                  )}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        )}
      </div>
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 ps-5.5 text-xs text-muted-foreground">
        {props.targetTitle === null ? null : (
          <span>
            <T>
              In <Var>{props.targetTitle}</Var>
            </T>
          </span>
        )}
        <span aria-hidden>·</span>
        <span>{m(FACTORY_MERGE_MODE_LABELS[project.mergeMode])}</span>
        <span aria-hidden>·</span>
        {documentUrl === null ? (
          <span className="flex max-w-80 min-w-0 font-mono">
            <MiddleTruncate value={project.document.location} />
          </span>
        ) : (
          <a
            href={documentUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
          >
            <T>Design document</T>
            <ExternalLinkIcon className="size-3" aria-hidden />
          </a>
        )}
      </p>
      {counts.length === 0 ? null : (
        <ul
          className="m-0 flex list-none flex-wrap gap-1 p-0 ps-5.5"
          aria-label={gt`Tasks by state`}
        >
          {counts.map(([state, count]) => (
            <li key={state}>
              <Badge variant="outline">
                {m(FACTORY_TASK_STATE_LABELS[state])}
                <span className="tabular-nums text-muted-foreground">{count}</span>
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {!props.open ? null : props.tasks.length === 0 ? (
        <p className="ps-5.5 text-sm text-muted-foreground">
          {project.state === "splitting" ? (
            <T>The lead is splitting the document into tasks.</T>
          ) : (
            <T>No tasks.</T>
          )}
        </p>
      ) : (
        <FactoryTaskTable
          environmentId={props.environmentId}
          project={project}
          tasks={props.tasks}
          onTaskAction={props.onTaskAction}
        />
      )}
    </section>
  );
}

export function FactoryTaskTable(props: {
  readonly environmentId: EnvironmentId;
  readonly project: FactoryProject;
  readonly tasks: ReadonlyArray<FactoryTask>;
  readonly onTaskAction: (taskId: FactoryTaskId, action: FactoryTaskAction) => void;
}) {
  const [expanded, setExpanded] = useState<FactoryTaskId | null>(null);
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>
            <T context="table column, a factory task's title">Task</T>
          </TableHead>
          <TableHead>
            <T context="table column, a factory task's state">State</T>
          </TableHead>
          <TableHead>
            <T context="table column, the model working on a task">Model</T>
          </TableHead>
          <TableHead>
            <T context="table column, how many workers a task has had">Attempts</T>
          </TableHead>
          <TableHead>
            <T context="table column, the worker's thread">Worker</T>
          </TableHead>
          <TableHead>
            <T>Pull request</T>
          </TableHead>
          <TableHead>
            <T context="table column, the reviewer's verdict">Review</T>
          </TableHead>
          <TableHead>
            <span className="sr-only">
              <T context="table column, a task's menu">Actions</T>
            </span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {props.tasks.map((task) => (
          <FactoryTaskRows
            key={task.id}
            environmentId={props.environmentId}
            project={props.project}
            task={task}
            expanded={expanded === task.id}
            onToggle={() => setExpanded(expanded === task.id ? null : task.id)}
            onTaskAction={props.onTaskAction}
          />
        ))}
      </TableBody>
    </Table>
  );
}

function FactoryTaskRows(props: {
  readonly environmentId: EnvironmentId;
  readonly project: FactoryProject;
  readonly task: FactoryTask;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onTaskAction: (taskId: FactoryTaskId, action: FactoryTaskAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { task } = props;
  const checks = factoryTaskChecks(task);
  const review = factoryTaskReview(task);
  // A rejection's reasons already show under the review; progress notes only while it works.
  const reasonShownInReview = review !== null && "reasons" in review;
  const note =
    (reasonShownInReview ? null : task.stateReason) ??
    (task.state === "working" ? (task.lastProgress?.text ?? null) : null);
  const actions = factoryTaskActions(task, props.project);
  const pullRequestUrl =
    task.result?.kind === "pull_request" ? httpUrlOrNull(task.result.pullRequestUrl) : null;
  const pullRequestNumber =
    pullRequestUrl === null
      ? null
      : (sourceControlClients.parseChangeRequestUrl(pullRequestUrl)?.link.number ?? null);
  return (
    <>
      <TableRow data-factory-task={task.key} data-state={task.state}>
        <TableCell className="max-w-72">
          <button
            type="button"
            className="flex max-w-full min-w-0 flex-col items-start text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            aria-expanded={props.expanded}
            aria-label={gt`History of ${{ task: task.title }}`}
            onClick={props.onToggle}
          >
            <span className="max-w-full truncate text-sm text-foreground">{task.title}</span>
            <span className="text-muted-foreground">
              {m(FACTORY_TASK_KIND_LABELS[task.kind])}
              {task.complexity === "complex" ? (
                <>
                  {" · "}
                  <T context="factory task complexity">complex</T>
                </>
              ) : null}
            </span>
          </button>
        </TableCell>
        <TableCell className="max-w-64">
          <div className="flex min-w-0 flex-col">
            <span className="text-foreground">{m(FACTORY_TASK_STATE_LABELS[task.state])}</span>
            {note === null ? null : (
              <span className="line-clamp-2 whitespace-normal text-muted-foreground">{note}</span>
            )}
          </div>
        </TableCell>
        <TableCell>
          <span className="font-mono">{task.modelRoute?.model}</span>
        </TableCell>
        <TableCell>
          <span className="tabular-nums">{task.attempts}</span>
          {task.rejections === 0 ? null : (
            <span className="text-muted-foreground">
              {" · "}
              {gt`${plural({ count: task.rejections }, { one: part`${{ count: task.rejections }} rejection`, other: part`${{ count: task.rejections }} rejections` })}`}
            </span>
          )}
        </TableCell>
        <TableCell>
          {task.workerThreadId === null ? null : (
            <ThreadLink
              environmentId={props.environmentId}
              threadId={task.workerThreadId}
              label={gt`Open the worker's thread for ${{ task: task.title }}`}
            >
              <T context="button, opens a thread">Open</T>
            </ThreadLink>
          )}
        </TableCell>
        <TableCell>
          {task.result?.kind === "report" ? (
            <span className="text-muted-foreground">
              <T context="a factory task's result that is a written report, not a pull request">
                Report
              </T>
            </span>
          ) : pullRequestUrl === null || task.result?.kind !== "pull_request" ? null : (
            <span className="flex items-center gap-1.5">
              <a
                href={pullRequestUrl}
                target="_blank"
                rel="noreferrer"
                className="text-foreground underline-offset-2 hover:underline"
              >
                {pullRequestNumber === null ? gt`Pull request` : `#${pullRequestNumber}`}
              </a>
              <span className="font-mono text-muted-foreground">
                {task.result.headSha.slice(0, 7)}
              </span>
              {checks === "pending" ? (
                <Badge variant="info">
                  <T>Checks running</T>
                </Badge>
              ) : checks === "passing" ? (
                <Badge variant="success">
                  <T>Checks passed</T>
                </Badge>
              ) : null}
            </span>
          )}
        </TableCell>
        <TableCell className="max-w-64">
          {review === null ? null : review.kind === "reviewing" ? (
            task.reviewerThreadId === null ? (
              <T>Waiting for a reviewer</T>
            ) : (
              <ThreadLink
                environmentId={props.environmentId}
                threadId={task.reviewerThreadId}
                label={gt`Open the reviewer's thread for ${{ task: task.title }}`}
              >
                <T context="a reviewer is checking the task now">Reviewing</T>
              </ThreadLink>
            )
          ) : review.kind === "approved" ? (
            <Badge variant="success">
              <T context="review verdict">Approved</T>
            </Badge>
          ) : (
            <div className="flex min-w-0 flex-col items-start">
              <Badge variant={review.kind === "changes_requested" ? "warning" : "info"}>
                {review.kind === "changes_requested" ? (
                  <T context="review verdict">Changes requested</T>
                ) : (
                  <T context="review verdict">Inconclusive</T>
                )}
              </Badge>
              {review.reasons === null ? null : (
                <span className="line-clamp-2 whitespace-normal text-muted-foreground">
                  {review.reasons}
                </span>
              )}
            </div>
          )}
        </TableCell>
        <TableCell>
          {actions.length === 0 ? null : (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Actions for ${{ task: task.title }}`}
                  />
                }
              >
                <MoreHorizontalIcon className="size-4" />
              </MenuTrigger>
              <MenuPopup align="end">
                {actions.map((action) => (
                  <MenuItem key={action} onClick={() => props.onTaskAction(task.id, action)}>
                    {action === "cancel" ? (
                      <>
                        <XIcon />
                        {gt`Cancel task`}
                      </>
                    ) : (
                      <>
                        <RotateCcwIcon />
                        {gt`Reopen task`}
                      </>
                    )}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          )}
        </TableCell>
      </TableRow>
      {props.expanded ? (
        <TableRow>
          <TableCell colSpan={8} className="whitespace-normal">
            <FactoryTaskHistory environmentId={props.environmentId} task={task} />
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
}
