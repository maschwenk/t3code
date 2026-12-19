import type { FactoryView } from "@t3tools/client-runtime/state/factory";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  EnvironmentId,
  FactoryAsk,
  FactoryAskId,
  FactoryProject,
  FactoryProjectAction,
  FactoryProjectId,
  FactoryProjectState,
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
  UndoIcon,
  XIcon,
} from "lucide-react";
import { Fragment, memo, type ReactNode, useId, useState } from "react";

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
  groupTasksByProject,
  heldMergeAsk,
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

/** What this client may change; the server checks every call again. */
export interface FactoryPermissions {
  readonly start: boolean;
  readonly changeProjects: boolean;
  readonly changeTasks: boolean;
  readonly reopenAsks: boolean;
}

type ProjectActionHandler = (projectId: FactoryProjectId, action: FactoryProjectAction) => void;
type TaskActionHandler = (taskId: FactoryTaskId, action: FactoryTaskAction) => void;
type ReopenAskHandler = (askId: FactoryAskId) => void;

const NO_TASKS: ReadonlyArray<FactoryTask> = [];
const NO_GROUPS: ReadonlyMap<FactoryProjectId, ReadonlyArray<FactoryTask>> = new Map();

const isEnded = (project: FactoryProject) =>
  project.state === "done" || project.state === "cancelled";

/** Live projects first, newest first; finished ones after, folded. */
export function FactoryProjectList(props: {
  readonly environmentId: EnvironmentId;
  readonly view: FactoryView;
  readonly targetProjects: ReadonlyArray<FactoryTargetProject>;
  readonly permissions: FactoryPermissions;
  readonly onProjectAction: ProjectActionHandler;
  readonly onTaskAction: TaskActionHandler;
  readonly onReopenAsk: ReopenAskHandler;
}) {
  const [toggled, setToggled] = useState<ReadonlySet<FactoryProjectId>>(new Set());
  // Kept across renders so a project whose tasks did not change hands its section the same array.
  const [grouped, setGrouped] = useState(() => ({
    source: props.view.tasks,
    groups: groupTasksByProject(props.view.tasks, NO_GROUPS),
  }));
  const groups =
    grouped.source === props.view.tasks
      ? grouped.groups
      : groupTasksByProject(props.view.tasks, grouped.groups);
  if (grouped.source !== props.view.tasks) setGrouped({ source: props.view.tasks, groups });
  const onToggle = (projectId: FactoryProjectId) =>
    setToggled((current) => {
      const next = new Set(current);
      if (!next.delete(projectId)) next.add(projectId);
      return next;
    });
  const projects = [...props.view.projects.values()].sort(
    (a, b) => Number(isEnded(a)) - Number(isEnded(b)) || b.createdAt.localeCompare(a.createdAt),
  );
  return (
    <div className="flex flex-col gap-6">
      {projects.map((project) => (
        <FactoryProjectSection
          key={project.id}
          environmentId={props.environmentId}
          project={project}
          tasks={groups.get(project.id) ?? NO_TASKS}
          asks={props.view.asks}
          targetTitle={
            props.targetProjects.find((target) => target.id === project.projectId)?.title ?? null
          }
          open={isEnded(project) === toggled.has(project.id)}
          onToggle={onToggle}
          canChangeProject={props.permissions.changeProjects}
          canChangeTasks={props.permissions.changeTasks}
          canReopenAsks={props.permissions.reopenAsks}
          onProjectAction={props.onProjectAction}
          onTaskAction={props.onTaskAction}
          onReopenAsk={props.onReopenAsk}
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

const FactoryProjectSection = memo(function FactoryProjectSection(props: {
  readonly environmentId: EnvironmentId;
  readonly project: FactoryProject;
  readonly tasks: ReadonlyArray<FactoryTask>;
  readonly asks: ReadonlyMap<FactoryAskId, FactoryAsk>;
  readonly targetTitle: string | null;
  readonly open: boolean;
  readonly onToggle: (projectId: FactoryProjectId) => void;
  readonly canChangeProject: boolean;
  readonly canChangeTasks: boolean;
  readonly canReopenAsks: boolean;
  readonly onProjectAction: ProjectActionHandler;
  readonly onTaskAction: TaskActionHandler;
  readonly onReopenAsk: ReopenAskHandler;
}) {
  const gt = useGT();
  const m = useMessages();
  const { project } = props;
  const documentUrl =
    project.document.kind === "url" ? httpUrlOrNull(project.document.location) : null;
  const counts = factoryTaskStateCounts(props.tasks);
  const actions = props.canChangeProject ? factoryProjectActions(project.state) : [];
  const details: Array<readonly [string, ReactNode]> = [
    ...(props.targetTitle === null
      ? []
      : [
          [
            "target",
            <T key="target">
              In <Var>{props.targetTitle}</Var>
            </T>,
          ] as const,
        ]),
    ["merge", m(FACTORY_MERGE_MODE_LABELS[project.mergeMode])],
    [
      "document",
      documentUrl === null ? (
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
      ),
    ],
  ];
  return (
    <section className="flex flex-col gap-2" aria-label={project.title}>
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="flex min-w-0 text-sm font-medium text-foreground">
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            aria-expanded={props.open}
            onClick={() => props.onToggle(project.id)}
          >
            {props.open ? (
              <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            ) : (
              <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span className="truncate">{project.title}</span>
          </button>
        </h2>
        <Badge variant={project.state === "awaiting_split_approval" ? "warning" : "outline"}>
          {m(FACTORY_PROJECT_STATE_LABELS[project.state])}
        </Badge>
        <div className="min-w-0 flex-1" />
        {project.leadThreadId === null || project.leadStartedAt === null ? null : (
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
        {details.map(([key, node], index) => (
          <Fragment key={key}>
            {index === 0 ? null : <span aria-hidden>·</span>}
            <span className="flex min-w-0">{node}</span>
          </Fragment>
        ))}
      </p>
      {project.splitSummary ? (
        <p className="line-clamp-3 max-w-3xl ps-5.5 text-xs whitespace-pre-wrap text-muted-foreground">
          {project.splitSummary}
        </p>
      ) : null}
      {counts.length === 0 ? null : (
        <ul
          className="m-0 flex list-none flex-wrap gap-1 p-0 ps-5.5"
          aria-label={gt`Tasks by state`}
        >
          {counts.map(([state, count]) => (
            <li key={state}>
              <Badge variant="outline">
                {m(FACTORY_TASK_STATE_LABELS[state])}
                <span className="text-muted-foreground tabular-nums">{count}</span>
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
          asks={props.asks}
          canChangeTasks={props.canChangeTasks}
          canReopenAsks={props.canReopenAsks}
          onTaskAction={props.onTaskAction}
          onReopenAsk={props.onReopenAsk}
        />
      )}
    </section>
  );
});

function FactoryTaskTable(props: {
  readonly environmentId: EnvironmentId;
  readonly project: FactoryProject;
  readonly tasks: ReadonlyArray<FactoryTask>;
  readonly asks: ReadonlyMap<FactoryAskId, FactoryAsk>;
  readonly canChangeTasks: boolean;
  readonly canReopenAsks: boolean;
  readonly onTaskAction: TaskActionHandler;
  readonly onReopenAsk: ReopenAskHandler;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<FactoryTaskId | null>(null);
  const onToggle = (taskId: FactoryTaskId) =>
    setExpanded((current) => (current === taskId ? null : taskId));
  const asks = [...props.asks.values()];
  return (
    <Table aria-label={gt`Tasks in ${{ project: props.project.title }}`}>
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
            task={task}
            projectState={props.project.state}
            heldAsk={heldMergeAsk(task, asks, props.project.state)}
            expanded={expanded === task.id}
            onToggle={onToggle}
            canChangeTasks={props.canChangeTasks}
            canReopenAsks={props.canReopenAsks}
            onTaskAction={props.onTaskAction}
            onReopenAsk={props.onReopenAsk}
          />
        ))}
      </TableBody>
    </Table>
  );
}

const FactoryTaskRows = memo(function FactoryTaskRows(props: {
  readonly environmentId: EnvironmentId;
  readonly task: FactoryTask;
  readonly projectState: FactoryProjectState;
  /** The merge card the user held, which the menu can bring back. */
  readonly heldAsk: FactoryAsk | null;
  readonly expanded: boolean;
  readonly onToggle: (taskId: FactoryTaskId) => void;
  readonly canChangeTasks: boolean;
  readonly canReopenAsks: boolean;
  readonly onTaskAction: TaskActionHandler;
  readonly onReopenAsk: ReopenAskHandler;
}) {
  const gt = useGT();
  const m = useMessages();
  const historyId = useId();
  const { task, heldAsk } = props;
  const checks = factoryTaskChecks(task);
  const review = factoryTaskReview(task);
  // A rejection's reasons already show under the review; progress notes only while it works.
  const reasonShownInReview = review !== null && "reasons" in review;
  const note =
    (reasonShownInReview ? null : task.stateReason) ??
    (task.state === "working" ? (task.lastProgress?.text ?? null) : null);
  const reasoned =
    review?.kind === "changes_requested" || review?.kind === "inconclusive" ? review : null;
  const actions = props.canChangeTasks ? factoryTaskActions(task, props.projectState) : [];
  const canBringBack = heldAsk !== null && props.canReopenAsks;
  const pullRequest = task.result?.kind === "pull_request" ? task.result : null;
  const pullRequestUrl = pullRequest === null ? null : httpUrlOrNull(pullRequest.pullRequestUrl);
  const pullRequestNumber =
    pullRequestUrl === null
      ? null
      : (sourceControlClients.parseChangeRequestUrl(pullRequestUrl)?.link.number ?? null);
  return (
    <>
      <TableRow data-factory-task={task.key} data-state={task.state}>
        <TableCell className="max-w-64">
          <div className="flex min-w-0 flex-col items-start">
            <button
              type="button"
              className="flex max-w-full min-w-0 items-center gap-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              aria-expanded={props.expanded}
              aria-controls={props.expanded ? historyId : undefined}
              onClick={() => props.onToggle(task.id)}
            >
              {props.expanded ? (
                <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              ) : (
                <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              )}
              <span className="max-w-full truncate text-sm text-foreground">{task.title}</span>
            </button>
            <span className="ps-4.5 text-muted-foreground">
              {m(FACTORY_TASK_KIND_LABELS[task.kind])}
              {task.complexity === "complex" ? (
                <>
                  {" · "}
                  <T context="factory task complexity">complex</T>
                </>
              ) : null}
              {task.addedAfterSplit === true ? (
                <>
                  {" · "}
                  <T context="a factory task the lead added after the split was approved">
                    follow-up
                  </T>
                </>
              ) : null}
            </span>
          </div>
        </TableCell>
        <TableCell className="max-w-52">
          <div className="flex min-w-0 flex-col items-start gap-0.5">
            <span className="text-foreground">{m(FACTORY_TASK_STATE_LABELS[task.state])}</span>
            {heldAsk === null ? null : (
              <Badge variant="outline">
                <T context="a merge the user put on hold">Held</T>
              </Badge>
            )}
            {note === null ? null : (
              <span className="line-clamp-2 whitespace-normal text-muted-foreground">{note}</span>
            )}
          </div>
        </TableCell>
        <TableCell>
          <span className="font-mono">{task.modelRoute?.model}</span>
        </TableCell>
        <TableCell>
          <div className="flex flex-col">
            <span className="tabular-nums">{task.attempts}</span>
            {task.rejections === 0 ? null : (
              <span className="text-muted-foreground">
                {gt`${plural({ count: task.rejections }, { one: part`${{ count: task.rejections }} rejection`, other: part`${{ count: task.rejections }} rejections` })}`}
              </span>
            )}
          </div>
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
            <div className="flex min-w-0 flex-col items-start">
              <span className="text-muted-foreground">
                <T context="a factory task's result that is a written report, not a pull request">
                  Report
                </T>
              </span>
              <span className="flex max-w-56 min-w-0 font-mono text-muted-foreground">
                <MiddleTruncate value={task.result.filePath} />
              </span>
            </div>
          ) : pullRequest === null ? null : (
            <span className="flex items-center gap-1.5">
              {pullRequestUrl === null ? (
                <span className="text-foreground">{gt`Pull request`}</span>
              ) : (
                <a
                  href={pullRequestUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-foreground underline-offset-2 hover:underline"
                >
                  {pullRequestNumber === null ? gt`Pull request` : `#${pullRequestNumber}`}
                </a>
              )}
              <span className="font-mono text-muted-foreground">
                {pullRequest.headSha.slice(0, 7)}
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
          ) : review.kind === "proving" && task.reviewerThreadId !== null ? (
            <ThreadLink
              environmentId={props.environmentId}
              threadId={task.reviewerThreadId}
              label={gt`Open the proof checker's thread for ${{ task: task.title }}`}
            >
              <T>Checking the proof</T>
            </ThreadLink>
          ) : review.kind === "approved" || review.kind === "proving" ? (
            <Badge variant="success">
              <T context="review verdict">Approved</T>
            </Badge>
          ) : reasoned === null ? null : (
            <div className="flex min-w-0 flex-col items-start">
              <Badge variant={reasoned.kind === "changes_requested" ? "warning" : "info"}>
                {reasoned.kind === "changes_requested" ? (
                  <T context="review verdict">Changes requested</T>
                ) : (
                  <T context="review verdict">Inconclusive</T>
                )}
              </Badge>
              {reasoned.reasons === null ? null : (
                <span className="line-clamp-2 whitespace-normal text-muted-foreground">
                  {reasoned.reasons}
                </span>
              )}
            </div>
          )}
        </TableCell>
        <TableCell>
          {actions.length === 0 && !canBringBack ? null : (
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
                {canBringBack ? (
                  <MenuItem onClick={() => props.onReopenAsk(heldAsk.id)}>
                    <UndoIcon />
                    {gt`Bring back the merge card`}
                  </MenuItem>
                ) : null}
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
        <TableRow id={historyId}>
          <TableCell colSpan={8} className="whitespace-normal">
            <FactoryTaskHistory environmentId={props.environmentId} task={task} />
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
});
