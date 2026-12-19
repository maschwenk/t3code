import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { FactoryView } from "@t3tools/client-runtime/state/factory";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  FactoryAskId,
  FactoryCreateProjectInput,
  FactoryProjectAction,
  FactoryProjectId,
  FactoryTaskAction,
  FactoryTaskId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { FactoryIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { isElectron } from "../../env";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useProjects } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import {
  factory,
  FACTORY_PATH,
  useFactoryEnvironmentIds,
  useFactorySettings,
} from "../../state/factory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import type { FloorStation } from "../factoryFloor/floorState";
import { LazyFactoryFloor } from "../factoryFloor/LazyFactoryFloor";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { factoryFloorState } from "./factoryBoard.logic";
import { FactoryComplaints } from "./FactoryComplaints";
import { FactoryProjectList, type FactoryPermissions } from "./FactoryProjectList";
import { FactoryStartProjectDialog, type FactoryTargetProject } from "./FactoryStartProjectDialog";

export type FactoryPageView = "tasks" | "floor" | "complaints";

export interface FactorySearch {
  readonly view?: Exclude<FactoryPageView, "tasks"> | undefined;
  /** The machine to show when more than one has the factory on. */
  readonly env?: string | undefined;
}

/** The agent factory's projects and tasks, its office floor, and agents' complaints. */
export function FactoryPage(props: { readonly search: FactorySearch }) {
  const environmentIds = useFactoryEnvironmentIds();
  const environmentId =
    environmentIds.find((id) => id === props.search.env) ?? environmentIds[0] ?? null;
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {environmentId === null ? (
        <FactoryUnavailable />
      ) : (
        <FactoryScreen
          key={environmentId}
          environmentId={environmentId}
          environmentIds={environmentIds}
          pageView={props.search.view ?? "tasks"}
        />
      )}
    </SidebarInset>
  );
}

function FactoryHeader(props: { readonly children?: ReactNode }) {
  const gt = useGT();
  return (
    <WorkspacePageHeader electron={isElectron} className="relative bg-background">
      <WorkspaceBreadcrumb ariaLabel={gt`Agent factory breadcrumb`}>
        <WorkspaceBreadcrumbItem current>
          <h1 className="truncate">
            <T>Agent factory</T>
          </h1>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      <div className="min-w-0 flex-1" />
      {props.children}
    </WorkspacePageHeader>
  );
}

function FactoryUnavailable() {
  const connected = useConnectedEnvironmentIds();
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <FactoryHeader />
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FactoryIcon />
          </EmptyMedia>
          {connected.length === 0 ? (
            <>
              <EmptyTitle>
                <T>No environment connected</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>The agent factory shows up once this app is connected to its machine.</T>
              </EmptyDescription>
            </>
          ) : (
            <>
              <EmptyTitle>
                <T>The agent factory is off</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Turn it on in{" "}
                  <Link to="/settings/labs" className="underline underline-offset-2">
                    Settings → Labs
                  </Link>
                  .
                </T>
              </EmptyDescription>
            </>
          )}
        </EmptyHeader>
      </Empty>
    </div>
  );
}

function FactoryScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly pageView: FactoryPageView;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const live = useEnvironmentQuery(factory.live({ environmentId, input: {} }));
  const maxWorkers = useFactorySettings(environmentId)?.maxWorkers ?? 0;
  const targetProjects: ReadonlyArray<FactoryTargetProject> = useProjects()
    .filter((project) => project.environmentId === environmentId)
    .map((project) => ({ id: project.id, title: project.title }));
  const permissions: FactoryPermissions = {
    start: useAtomValue(factory.createProject.permissionAtom(environmentId)),
    changeProjects: useAtomValue(factory.setProjectState.permissionAtom(environmentId)),
    changeTasks: useAtomValue(factory.setTaskState.permissionAtom(environmentId)),
    reopenAsks: useAtomValue(factory.reopenAsk.permissionAtom(environmentId)),
  };
  const [startOpen, setStartOpen] = useState(false);
  const createProject = useAtomCommand(factory.createProject, { label: "factory start project" });
  const setProjectState = useAtomCommand(factory.setProjectState, {
    label: "factory project state",
  });
  const setTaskState = useAtomCommand(factory.setTaskState, { label: "factory task state" });
  const reopenAsk = useAtomCommand(factory.reopenAsk, { label: "factory reopen ask" });

  const reportFailure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: errorDisplayMessage(squashAtomCommandFailure(result), resolve) ?? undefined,
      }),
    );
  };
  const startProject = async (input: FactoryCreateProjectInput) => {
    const result = await createProject({ environmentId, input });
    reportFailure(gt`Could not start the project`, result);
    return result._tag === "Success";
  };
  const actOnProject = async (projectId: FactoryProjectId, action: FactoryProjectAction) => {
    reportFailure(
      gt`Could not change the project`,
      await setProjectState({ environmentId, input: { projectId, action } }),
    );
  };
  const actOnTask = async (taskId: FactoryTaskId, action: FactoryTaskAction) => {
    reportFailure(
      gt`Could not change the task`,
      await setTaskState({ environmentId, input: { taskId, action } }),
    );
  };
  const bringBackAsk = async (askId: FactoryAskId) => {
    reportFailure(
      gt`Could not bring the card back`,
      await reopenAsk({ environmentId, input: { askId } }),
    );
  };
  // Stable so a task change re-renders only its own row, not every handler-holding child.
  const onProjectAction = useStableCallback(
    (projectId: FactoryProjectId, action: FactoryProjectAction) =>
      void actOnProject(projectId, action),
  );
  const onTaskAction = useStableCallback(
    (taskId: FactoryTaskId, action: FactoryTaskAction) => void actOnTask(taskId, action),
  );
  const onReopenAsk = useStableCallback((askId: FactoryAskId) => void bringBackAsk(askId));
  // The machine stays in the address only when there is a choice of machines.
  const env = props.environmentIds.length > 1 ? { env: environmentId } : {};
  const showView = useStableCallback((next: FactoryPageView) => {
    void navigate({
      to: FACTORY_PATH,
      search: next === "tasks" ? env : { ...env, view: next },
      replace: true,
    });
  });
  const showEnvironment = (next: EnvironmentId) => {
    void navigate({
      to: FACTORY_PATH,
      search: props.pageView === "tasks" ? { env: next } : { env: next, view: props.pageView },
      replace: true,
    });
  };
  const labelOf = (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id)?.label ?? id;

  const view = live.data;
  return (
    <FactoryFrame
      pageView={props.pageView}
      onViewChange={showView}
      canStart={permissions.start}
      onStart={() => setStartOpen(true)}
      environmentPicker={
        props.environmentIds.length > 1 ? (
          <Select
            value={environmentId}
            onValueChange={(value) => {
              const picked = props.environmentIds.find((id) => id === value);
              if (picked !== undefined) showEnvironment(picked);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto max-w-56"
              aria-label={gt({ context: "a T3 Code server to pick" })`Environment`}
            >
              <SelectValue>{labelOf(environmentId)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {props.environmentIds.map((id) => (
                <SelectItem key={id} value={id}>
                  {labelOf(id)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null
      }
    >
      {view === null ? (
        live.error !== null ? (
          <p className="text-sm text-destructive">{live.error}</p>
        ) : (
          <p className="text-sm text-muted-foreground" role="status">
            <T>Loading the factory…</T>
          </p>
        )
      ) : (
        <FactoryBody
          environmentId={environmentId}
          pageView={props.pageView}
          view={view}
          maxWorkers={maxWorkers}
          targetProjects={targetProjects}
          permissions={permissions}
          onStart={() => setStartOpen(true)}
          onOpenNeedsYou={() => void navigate({ to: "/ceo" })}
          onSelectView={showView}
          onProjectAction={onProjectAction}
          onTaskAction={onTaskAction}
          onReopenAsk={onReopenAsk}
        />
      )}
      {permissions.start ? (
        <FactoryStartProjectDialog
          open={startOpen}
          onOpenChange={setStartOpen}
          projects={targetProjects}
          onStart={startProject}
        />
      ) : null}
    </FactoryFrame>
  );
}

/** The page's header with its view switch and start button, around the scrolling body. */
export function FactoryFrame(props: {
  readonly pageView: FactoryPageView;
  readonly onViewChange: (view: FactoryPageView) => void;
  readonly canStart: boolean;
  readonly onStart: () => void;
  readonly environmentPicker?: ReactNode;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const views = [
    { value: "tasks", label: gt({ context: "factory page view: projects and tasks" })`Tasks` },
    { value: "floor", label: gt({ context: "factory page view: the animated office" })`Floor` },
    { value: "complaints", label: gt`Complaints` },
  ] as const;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <FactoryHeader>
        <span className="flex items-center gap-2 [-webkit-app-region:no-drag]">
          {props.environmentPicker}
          <ToggleGroup
            aria-label={gt`Factory view`}
            variant="segmented"
            value={[props.pageView]}
            onValueChange={(next) => {
              const picked = views.find((entry) => entry.value === next[0]);
              if (picked !== undefined) props.onViewChange(picked.value);
            }}
          >
            {views.map((entry) => (
              <Toggle key={entry.value} value={entry.value}>
                {entry.label}
              </Toggle>
            ))}
          </ToggleGroup>
          {props.canStart ? (
            <Button size="xs" variant="outline" onClick={props.onStart}>
              <PlusIcon className="size-3" />
              <T>Start project</T>
            </Button>
          ) : null}
        </span>
      </FactoryHeader>
      <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <WorkspacePageContainer width={props.pageView === "tasks" ? "expanded" : "wide"}>
          {props.children}
        </WorkspacePageContainer>
      </div>
    </div>
  );
}

/** Which view a floor station opens: complaints for the trash can, the task table otherwise. */
const viewOfStation = (station: Exclude<FloorStation, "needsYou">): FactoryPageView =>
  station === "friction" ? "complaints" : "tasks";

/** What each view shows of the factory; data comes in so tests can seed it. */
export function FactoryBody(props: {
  readonly environmentId: EnvironmentId;
  readonly pageView: FactoryPageView;
  readonly view: FactoryView;
  readonly maxWorkers: number;
  readonly targetProjects: ReadonlyArray<FactoryTargetProject>;
  readonly permissions: FactoryPermissions;
  readonly onStart: () => void;
  readonly onOpenNeedsYou: () => void;
  readonly onSelectView: (view: FactoryPageView) => void;
  readonly onProjectAction: (projectId: FactoryProjectId, action: FactoryProjectAction) => void;
  readonly onTaskAction: (taskId: FactoryTaskId, action: FactoryTaskAction) => void;
  readonly onReopenAsk: (askId: FactoryAskId) => void;
}) {
  const gt = useGT();
  if (props.pageView === "floor") {
    return (
      <LazyFactoryFloor
        state={factoryFloorState(props.view, {
          maxWorkers: props.maxWorkers,
          freeSeatTitle: gt`A free worker seat`,
        })}
        onOpenNeedsYou={props.onOpenNeedsYou}
        onSelectStation={(station) => props.onSelectView(viewOfStation(station))}
      />
    );
  }
  if (props.pageView === "complaints") {
    return <FactoryComplaints environmentId={props.environmentId} view={props.view} />;
  }
  if (props.view.projects.size === 0) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FactoryIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>No factory projects</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>
              Start one from a finished design document. A lead agent splits it into tasks, workers
              do them, and a reviewer from another model family checks each one.
            </T>
          </EmptyDescription>
        </EmptyHeader>
        {props.permissions.start ? (
          <Button size="sm" onClick={props.onStart}>
            <PlusIcon className="size-3.5" />
            <T>Start project</T>
          </Button>
        ) : null}
      </Empty>
    );
  }
  return (
    <FactoryProjectList
      environmentId={props.environmentId}
      view={props.view}
      targetProjects={props.targetProjects}
      permissions={props.permissions}
      onProjectAction={props.onProjectAction}
      onTaskAction={props.onTaskAction}
      onReopenAsk={props.onReopenAsk}
    />
  );
}
