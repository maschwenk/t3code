import {
  type FactoryAsk,
  type FactoryAskId,
  type FactoryProject,
  type FactoryProjectId,
  type FactoryStreamItem,
  type FactoryTask,
  type FactoryTaskId,
  type FrictionReport,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** Friction reports a client keeps from the stream, newest first. */
export const FACTORY_VIEW_FRICTION_LIMIT = 50;

/** One environment's factory as its stream last left it. Attempts and verdicts come with `taskDetail`. */
export interface FactoryView {
  readonly loaded: boolean;
  readonly asOf: string | null;
  readonly projects: ReadonlyMap<FactoryProjectId, FactoryProject>;
  readonly tasks: ReadonlyMap<FactoryTaskId, FactoryTask>;
  readonly asks: ReadonlyMap<FactoryAskId, FactoryAsk>;
  readonly friction: ReadonlyArray<FrictionReport>;
}

export const EMPTY_FACTORY_VIEW: FactoryView = {
  loaded: false,
  asOf: null,
  projects: new Map(),
  tasks: new Map(),
  asks: new Map(),
  friction: [],
};

const withEntry = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> =>
  new Map(map).set(key, value);

/** Folds one stream item into the view. The snapshot replaces it; changes replace one entry. */
export const applyFactoryStreamItem = (view: FactoryView, item: FactoryStreamItem): FactoryView => {
  switch (item.kind) {
    case "snapshot":
      return {
        loaded: true,
        asOf: item.snapshot.asOf,
        projects: new Map(item.snapshot.projects.map((project) => [project.id, project])),
        tasks: new Map(item.snapshot.tasks.map((task) => [task.id, task])),
        asks: new Map(item.snapshot.asks.map((ask) => [ask.id, ask])),
        friction: item.snapshot.friction.slice(0, FACTORY_VIEW_FRICTION_LIMIT),
      };
    case "project":
      return { ...view, projects: withEntry(view.projects, item.project.id, item.project) };
    case "task":
      return { ...view, tasks: withEntry(view.tasks, item.task.id, item.task) };
    case "ask":
      return { ...view, asks: withEntry(view.asks, item.ask.id, item.ask) };
    case "friction":
      // A report filed while the snapshot was read can arrive in both.
      return {
        ...view,
        friction: [
          item.report,
          ...view.friction.filter((report) => report.id !== item.report.id),
        ].slice(0, FACTORY_VIEW_FRICTION_LIMIT),
      };
    case "attempt":
    case "verdict":
      return view;
  }
};

/**
 * Asks waiting on the user, oldest first: what CTO mode shows as factory cards. A paused or
 * cancelled project's asks stay open but wait until it resumes or reopens.
 */
export const openUserAsks = (view: FactoryView): ReadonlyArray<FactoryAsk> =>
  [...view.asks.values()]
    .filter((ask) => {
      const state = view.projects.get(ask.projectId)?.state;
      return (
        ask.addressedTo === "user" &&
        ask.status === "open" &&
        state !== undefined &&
        state !== "paused" &&
        state !== "cancelled"
      );
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

/**
 * The factory's stream and calls. Readers of `live` share one `factory.subscribe`, which ends
 * with `FactoryError` (`disabled`) while Labs → Agent factory is off.
 * @public
 */
export function createFactoryAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:factory:live",
      tag: WS_METHODS.factorySubscribe,
      idleTtlMs: 0,
      transform: (stream) =>
        stream.pipe(
          Stream.mapAccum(
            () => EMPTY_FACTORY_VIEW,
            (view, item) => {
              const next = applyFactoryStreamItem(view, item);
              return [next, [next]] as const;
            },
          ),
        ),
    }),
    taskDetail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:task-detail",
      tag: WS_METHODS.factoryGetTask,
    }),
    friction: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:factory:friction",
      tag: WS_METHODS.factoryListFriction,
    }),
    createProject: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:create-project",
      tag: WS_METHODS.factoryCreateProject,
    }),
    setProjectState: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:set-project-state",
      tag: WS_METHODS.factorySetProjectState,
    }),
    setTaskState: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:set-task-state",
      tag: WS_METHODS.factorySetTaskState,
    }),
    answerAsk: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:answer-ask",
      tag: WS_METHODS.factoryAnswerAsk,
    }),
    reopenAsk: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:factory:reopen-ask",
      tag: WS_METHODS.factoryReopenAsk,
    }),
  };
}
