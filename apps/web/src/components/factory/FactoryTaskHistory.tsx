import type { EnvironmentId, FactoryTask, FactoryTaskDetail } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import type { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react";
import { useEffect } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { factory } from "../../state/factory";
import { useEnvironmentQuery } from "../../state/query";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { httpUrlOrNull } from "./factoryBoard.logic";

/** One task's brief, attempts and every verdict, loaded when its row opens. */
export function FactoryTaskHistory(props: {
  readonly environmentId: EnvironmentId;
  readonly task: FactoryTask;
}) {
  return (
    <FactoryTaskHistoryFrom
      environmentId={props.environmentId}
      task={props.task}
      detail={factory.taskDetail({
        environmentId: props.environmentId,
        input: { taskId: props.task.id },
      })}
    />
  );
}

/** The history read from `detail`, reloaded whenever the live task is newer than it. */
export function FactoryTaskHistoryFrom<E>(props: {
  readonly environmentId: EnvironmentId;
  readonly task: FactoryTask;
  readonly detail: Atom.Atom<AsyncResult.AsyncResult<FactoryTaskDetail, E>>;
}) {
  const query = useEnvironmentQuery(props.detail);
  const { refresh } = query;
  const staleAt =
    query.data !== null && query.data.task.updatedAt !== props.task.updatedAt
      ? props.task.updatedAt
      : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads the history from the server when the live stream changes the task
  useEffect(() => {
    if (staleAt !== null) refresh();
  }, [staleAt, refresh]);

  if (query.error !== null && query.data === null) {
    return <p className="text-sm text-destructive">{query.error}</p>;
  }
  if (query.data === null) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        <T>Loading the task's history…</T>
      </p>
    );
  }
  return (
    <FactoryTaskHistoryView
      environmentId={props.environmentId}
      brief={props.task.brief}
      addedReason={props.task.addedAfterSplit === true ? (props.task.addedReason ?? null) : null}
      detail={query.data}
    />
  );
}

function FactoryTaskHistoryView(props: {
  readonly environmentId: EnvironmentId;
  readonly brief: string;
  /** Why the lead added this task after the split was approved. */
  readonly addedReason: string | null;
  readonly detail: FactoryTaskDetail;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const { attempts, verdicts } = props.detail;
  const when = (iso: string) => formatRelativeTimeLabel(iso, nowMs, resolve);
  return (
    <div className="flex flex-col gap-3 py-1 text-xs">
      {props.addedReason === null ? null : (
        <p className="max-w-3xl text-foreground">
          <T>
            Added after the split: <Var>{props.addedReason}</Var>
          </T>
        </p>
      )}
      <p className="line-clamp-6 max-w-3xl whitespace-pre-wrap text-muted-foreground">
        {props.brief}
      </p>
      {attempts.length === 0 ? null : (
        <ol className="m-0 flex list-none flex-col gap-1 p-0" aria-label={gt`Attempts`}>
          {attempts.map((attempt) => {
            const result = attempt.result;
            const url =
              result?.kind === "pull_request" ? httpUrlOrNull(result.pullRequestUrl) : null;
            return (
              <li key={attempt.id} className="flex flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-x-2">
                  <span className="font-medium text-foreground">
                    <T>
                      Attempt <Var>{attempt.number}</Var>
                    </T>
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {attempt.workerModel?.model}
                  </span>
                  <span className="text-muted-foreground">{when(attempt.startedAt)}</span>
                  {attempt.workerThreadId === null ? null : (
                    <Link
                      to="/$environmentId/$threadId"
                      params={{
                        environmentId: props.environmentId,
                        threadId: attempt.workerThreadId,
                      }}
                      className="underline-offset-2 hover:underline"
                    >
                      <T>Worker thread</T>
                    </Link>
                  )}
                  {url === null ? null : (
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      className="underline-offset-2 hover:underline"
                    >
                      <T>Pull request</T>
                    </a>
                  )}
                  {result?.kind === "report" ? (
                    <span className="font-mono break-all text-muted-foreground">
                      {result.filePath}
                    </span>
                  ) : null}
                </span>
                {result?.kind === "report" && result.summary !== "" ? (
                  <p className="max-w-3xl whitespace-pre-wrap text-foreground">{result.summary}</p>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      {verdicts.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No reviews yet.</T>
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label={gt`Reviews`}>
          {[...verdicts].reverse().map((verdict) => (
            <li key={verdict.id} className="flex flex-col gap-0.5">
              <span className="flex flex-wrap items-center gap-x-2">
                <Badge
                  variant={
                    verdict.verdict === "approve"
                      ? "success"
                      : verdict.verdict === "changes_requested"
                        ? "warning"
                        : "info"
                  }
                >
                  {verdict.verdict === "approve" ? (
                    <T context="review verdict">Approved</T>
                  ) : verdict.verdict === "changes_requested" ? (
                    <T context="review verdict">Changes requested</T>
                  ) : (
                    <T context="review verdict">Inconclusive</T>
                  )}
                </Badge>
                <span className="text-muted-foreground">
                  {verdict.stage === "proof" ? (
                    <T>After-merge proof</T>
                  ) : (
                    <T context="a review of submitted work">Review</T>
                  )}
                </span>
                <span className="font-mono text-muted-foreground">
                  {verdict.reviewerModel?.model}
                </span>
                <span className="text-muted-foreground">{when(verdict.recordedAt)}</span>
                {verdict.reviewerThreadId === null ? null : (
                  <Link
                    to="/$environmentId/$threadId"
                    params={{
                      environmentId: props.environmentId,
                      threadId: verdict.reviewerThreadId,
                    }}
                    className="underline-offset-2 hover:underline"
                  >
                    {verdict.stage === "proof" ? (
                      <T>Proof checker's thread</T>
                    ) : (
                      <T>Reviewer's thread</T>
                    )}
                  </Link>
                )}
              </span>
              <p className="max-w-3xl whitespace-pre-wrap text-foreground">{verdict.reasons}</p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
