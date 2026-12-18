import { describe, expect, it } from "@effect/vitest";
import {
  type FactoryAsk,
  FactoryAskId,
  type FactoryProject,
  FactoryProjectId,
  type FrictionReport,
  FrictionReportId,
  ProjectId,
} from "@t3tools/contracts";

import {
  applyFactoryStreamItem,
  EMPTY_FACTORY_VIEW,
  FACTORY_VIEW_FRICTION_LIMIT,
  openUserAsks,
} from "./factory.ts";

const project = (id: string, state: FactoryProject["state"]): FactoryProject => ({
  id: FactoryProjectId.make(id),
  title: id,
  document: { kind: "file", location: `/docs/${id}.md` },
  projectId: ProjectId.make("project:repo"),
  state,
  mergeMode: "full_send",
  leadThreadId: null,
  splitApprovedAt: null,
  createdAt: "2026-12-18T20:00:00.000Z",
  updatedAt: "2026-12-18T20:00:00.000Z",
});

const ask = (id: string, projectId: string, createdAt: string, patch: Partial<FactoryAsk> = {}) =>
  ({
    id: FactoryAskId.make(id),
    projectId: FactoryProjectId.make(projectId),
    taskId: null,
    addressedTo: "user",
    kind: "decision",
    title: id,
    body: "",
    options: [],
    recommended: null,
    askedBy: { role: "lead", threadId: null },
    status: "open",
    answer: null,
    createdAt,
    updatedAt: createdAt,
    ...patch,
  }) satisfies FactoryAsk;

const friction = (index: number): FrictionReport => ({
  id: FrictionReportId.make(`friction:${index}`),
  threadId: null,
  factoryProjectId: null,
  factoryTaskId: null,
  model: null,
  category: null,
  description: `report ${index}`,
  reportedAt: "2026-12-18T20:00:00.000Z",
});

describe("applyFactoryStreamItem", () => {
  it("starts from the snapshot and replaces one entry per change", () => {
    const loaded = applyFactoryStreamItem(EMPTY_FACTORY_VIEW, {
      kind: "snapshot",
      snapshot: {
        asOf: "2026-12-18T20:00:00.000Z",
        projects: [project("p1", "splitting")],
        tasks: [],
        asks: [],
        friction: [],
      },
    });
    expect(loaded.loaded).toBe(true);
    const running = applyFactoryStreamItem(loaded, {
      kind: "project",
      project: project("p1", "running"),
    });
    expect(running.projects.get(FactoryProjectId.make("p1"))?.state).toBe("running");
    // The earlier view is left as it was, so a renderer comparing views sees the change.
    expect(loaded.projects.get(FactoryProjectId.make("p1"))?.state).toBe("splitting");
  });

  it("keeps the newest friction reports first, up to the limit", () => {
    let view = EMPTY_FACTORY_VIEW;
    for (let index = 0; index < FACTORY_VIEW_FRICTION_LIMIT + 5; index += 1) {
      view = applyFactoryStreamItem(view, { kind: "friction", report: friction(index) });
    }
    expect(view.friction).toHaveLength(FACTORY_VIEW_FRICTION_LIMIT);
    expect(view.friction[0]?.description).toBe(`report ${FACTORY_VIEW_FRICTION_LIMIT + 4}`);
  });

  it("shows a report once when it arrives in the snapshot and again as a change", () => {
    const loaded = applyFactoryStreamItem(EMPTY_FACTORY_VIEW, {
      kind: "snapshot",
      snapshot: {
        asOf: "2026-12-18T20:00:00.000Z",
        projects: [],
        tasks: [],
        asks: [],
        friction: [friction(1)],
      },
    });
    const view = applyFactoryStreamItem(loaded, { kind: "friction", report: friction(1) });
    expect(view.friction.map((report) => report.id)).toEqual([friction(1).id]);
  });
});

describe("openUserAsks", () => {
  it("lists open asks to the user oldest first, skipping paused and cancelled projects", () => {
    let view = applyFactoryStreamItem(EMPTY_FACTORY_VIEW, {
      kind: "snapshot",
      snapshot: {
        asOf: "2026-12-18T20:00:00.000Z",
        projects: [project("live", "running"), project("paused", "paused")],
        tasks: [],
        asks: [
          ask("later", "live", "2026-12-18T20:05:00.000Z"),
          ask("earlier", "live", "2026-12-18T20:01:00.000Z"),
          ask("for-lead", "live", "2026-12-18T20:00:00.000Z", {
            addressedTo: "lead",
            kind: "question",
          }),
          ask("answered", "live", "2026-12-18T20:00:00.000Z", { status: "answered" }),
          ask("waiting", "paused", "2026-12-18T20:00:00.000Z"),
        ],
        friction: [],
      },
    });
    expect(openUserAsks(view).map((entry) => entry.id)).toEqual(["earlier", "later"]);

    // Resuming the project brings its ask back.
    view = applyFactoryStreamItem(view, { kind: "project", project: project("paused", "running") });
    expect(openUserAsks(view).map((entry) => entry.id)).toEqual(["waiting", "earlier", "later"]);
  });
});
