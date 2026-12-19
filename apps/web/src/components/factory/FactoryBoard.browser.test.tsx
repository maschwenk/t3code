import {
  EnvironmentId,
  FactoryAttemptId,
  type FactoryCreateProjectInput,
  type FactoryTaskDetail,
  FactoryVerdictId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FactoryBody, FactoryFrame, type FactoryPageView } from "./FactoryPage";
import type { FactoryPermissions } from "./FactoryProjectList";
import { FactoryStartProjectDialog } from "./FactoryStartProjectDialog";
import { FactoryTaskHistoryFrom } from "./FactoryTaskHistory";
import {
  TARGET_PROJECT_ID,
  factoryAsk,
  factoryProject,
  factoryTask,
  factoryView,
  frictionReport,
  model,
  pullRequestResult,
} from "./factoryBoard.testData";

const ENVIRONMENT_ID = EnvironmentId.make("environment:local");
const ALLOWED: FactoryPermissions = {
  start: true,
  changeProjects: true,
  changeTasks: true,
  reopenAsks: true,
};
const READ_ONLY: FactoryPermissions = {
  start: false,
  changeProjects: false,
  changeTasks: false,
  reopenAsks: false,
};

/** A task history server whose answer a test can make newer, counting how often it is asked. */
function historyServer() {
  const server = { loads: 0, updatedAt: "2026-12-18T20:00:00.000Z" };
  const atom = Atom.make(
    Effect.sync((): FactoryTaskDetail => {
      server.loads += 1;
      const task = factoryTask("p", "t", "in_review", { updatedAt: server.updatedAt });
      return {
        task,
        attempts: [],
        verdicts: [
          {
            id: FactoryVerdictId.make(`verdict:${server.updatedAt}`),
            taskId: task.id,
            attemptId: null,
            stage: "review",
            verdict: "changes_requested",
            reasons: `as of ${server.updatedAt}`,
            reviewerThreadId: null,
            reviewerModel: null,
            recordedAt: server.updatedAt,
          },
        ],
        asks: [],
      };
    }),
  );
  return { server, atom };
}

function body(
  pageView: FactoryPageView,
  view: ReturnType<typeof factoryView>,
  permissions = ALLOWED,
) {
  const onProjectAction = vi.fn();
  const onTaskAction = vi.fn();
  const onReopenAsk = vi.fn();
  const onSelectView = vi.fn();
  const element = (
    <FactoryBody
      environmentId={ENVIRONMENT_ID}
      pageView={pageView}
      view={view}
      maxWorkers={8}
      targetProjects={[{ id: TARGET_PROJECT_ID, title: "Shop" }]}
      permissions={permissions}
      onStart={() => {}}
      onOpenNeedsYou={() => {}}
      onSelectView={onSelectView}
      onProjectAction={onProjectAction}
      onTaskAction={onTaskAction}
      onReopenAsk={onReopenAsk}
    />
  );
  return { element, onProjectAction, onTaskAction, onReopenAsk, onSelectView };
}

describe("factory board", () => {
  it("starts a project from a document location, target project and title", async () => {
    const onStart = vi.fn(async (_input: FactoryCreateProjectInput) => true);
    const onOpenChange = vi.fn();
    await using _screen = await render(
      <FactoryStartProjectDialog
        open
        onOpenChange={onOpenChange}
        projects={[
          { id: TARGET_PROJECT_ID, title: "Shop" },
          { id: ProjectId.make("project:docs"), title: "Docs" },
        ]}
        onStart={onStart}
      />,
    );
    const start = page.getByRole("button", { name: "Start", exact: true });
    await expect.element(start).toBeDisabled();

    await userEvent.fill(page.getByLabelText("Design document"), " ~/plans/checkout.md ");
    await userEvent.fill(page.getByLabelText("Title (optional)"), "Checkout rewrite");
    // No project is picked for the user: the work must not land in whichever repo is listed first.
    await expect.element(page.getByText("Pick a project")).toBeVisible();
    await expect.element(start).toBeDisabled();
    await userEvent.click(page.getByRole("combobox", { name: "Project the work lands in" }));
    await userEvent.click(page.getByRole("option", { name: "Docs" }));
    await expect.element(start).toBeEnabled();
    await userEvent.click(page.getByLabelText("Title (optional)"));
    await userEvent.keyboard("{Enter}");

    expect(onStart).toHaveBeenCalledWith({
      document: { kind: "file", location: "~/plans/checkout.md" },
      projectId: ProjectId.make("project:docs"),
      title: "Checkout rewrite",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows each task's state, pull request, checks and review, and offers only valid moves", async () => {
    const view = factoryView({
      projects: [
        factoryProject("Checkout rewrite", "running", {
          splitSummary: "Covers the cart and pricing; leaves out payments.",
        }),
      ],
      tasks: [
        factoryTask("Checkout rewrite", "Queue the coupons", "queued", {
          ordinal: 0,
          addedAfterSplit: true,
          addedReason: "Coupons broke the new totals.",
        }),
        factoryTask("Checkout rewrite", "Split the cart", "awaiting_checks", {
          ordinal: 1,
          attempts: 1,
          workerThreadId: ThreadId.make("thread:worker-cart"),
          result: pullRequestResult(12),
        }),
        factoryTask("Checkout rewrite", "Price rounding", "changes_requested", {
          ordinal: 2,
          attempts: 1,
          rejections: 1,
          result: pullRequestResult(13),
          stateReason: "Rounds half down for negative totals.",
        }),
        factoryTask("Checkout rewrite", "Receipt email", "in_review", {
          ordinal: 3,
          result: { ...pullRequestResult(14), pullRequestUrl: "javascript:alert(1)" },
          reviewerThreadId: ThreadId.make("thread:reviewer"),
          reviewerModel: model("claude-opus-5-5"),
        }),
        factoryTask("Checkout rewrite", "Tax table", "failed", {
          ordinal: 4,
          stateReason: "Reviews asked for changes 4 times.",
        }),
        factoryTask("Checkout rewrite", "Analytics events", "proving", {
          ordinal: 5,
          result: pullRequestResult(15),
          reviewerThreadId: ThreadId.make("thread:proof"),
        }),
        factoryTask("Checkout rewrite", "Cart audit", "in_review", {
          ordinal: 6,
          kind: "other",
          result: { kind: "report", summary: "Found 3 dead paths.", filePath: "/tmp/audit.md" },
        }),
      ],
    });
    const { element, onTaskAction } = body("tasks", view);
    await using screen = await render(element);

    const row = (key: string) => screen.container.querySelector(`[data-factory-task='${key}']`);
    await expect
      .element(screen.getByRole("table", { name: "Tasks in Checkout rewrite" }))
      .toBeVisible();
    await expect.element(screen.getByText("Waiting for checks")).toBeVisible();
    await expect
      .element(screen.getByText("Covers the cart and pricing; leaves out payments."))
      .toBeVisible();
    expect(row("Queue the coupons")?.textContent).toContain("follow-up");
    expect(row("Split the cart")?.textContent).toContain("#12");
    expect(row("Split the cart")?.textContent).toContain("0123456");
    expect(row("Split the cart")?.textContent).toContain("Checks running");
    expect(row("Price rounding")?.textContent).toContain("Checks passed");
    expect(row("Price rounding")?.textContent).toContain("Rounds half down for negative totals.");
    expect(row("Price rounding")?.textContent).toContain("1 rejection");
    // An agent-written link that is not a web address is never a link, but the head and checks stay.
    expect(row("Receipt email")?.querySelector("a[href^='javascript']")).toBeNull();
    expect(row("Receipt email")?.textContent).toContain("0123456");
    expect(row("Receipt email")?.textContent).toContain("Checks passed");
    expect(row("Cart audit")?.textContent).toContain("/tmp/audit.md");
    await expect
      .element(screen.getByRole("link", { name: "Open the reviewer's thread for Receipt email" }))
      .toBeVisible();
    await expect
      .element(
        screen.getByRole("link", { name: "Open the proof checker's thread for Analytics events" }),
      )
      .toHaveAttribute("href", "/environment%3Alocal/thread%3Aproof");
    await expect
      .element(screen.getByRole("link", { name: "Open the worker's thread for Split the cart" }))
      .toHaveAttribute("href", "/environment%3Alocal/thread%3Aworker-cart");

    await userEvent.click(screen.getByRole("button", { name: "Actions for Tax table" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Reopen task" }));
    expect(onTaskAction).toHaveBeenCalledWith(
      factoryTask("Checkout rewrite", "Tax table", "failed").id,
      "reopen",
    );
  });

  it("shows a held merge and brings its card back", async () => {
    const task = factoryTask("Checkout rewrite", "Saved carts", "awaiting_merge", {
      result: pullRequestResult(20),
    });
    const held = factoryAsk("ask:merge", "Checkout rewrite", {
      kind: "merge",
      taskId: task.id,
      status: "answered",
      answer: { optionKey: "hold", text: null, by: "user", at: "2026-12-18T20:05:00.000Z" },
    });
    const view = factoryView({
      projects: [factoryProject("Checkout rewrite", "running")],
      tasks: [task],
      asks: [held],
    });
    const { element, onReopenAsk, onProjectAction } = body("tasks", view);
    await using screen = await render(element);

    await expect.element(screen.getByText("Held", { exact: true })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Saved carts" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Bring back the merge card" }));
    expect(onReopenAsk).toHaveBeenCalledWith(held.id);

    await userEvent.click(screen.getByRole("button", { name: "Actions for Checkout rewrite" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Pause" }));
    expect(onProjectAction).toHaveBeenCalledWith(view.projects.keys().next().value, "pause");
  });

  it("links a project's lead only once its thread has started", async () => {
    const view = factoryView({
      projects: [
        factoryProject("Checkout rewrite", "splitting", { leadStartedAt: null }),
        factoryProject("Gift cards", "splitting", { leadStartedAt: "2026-12-18T20:05:00.000Z" }),
      ],
    });
    const { element } = body("tasks", view);
    await using screen = await render(element);

    await expect
      .element(screen.getByRole("link", { name: "Open the lead's thread for Gift cards" }))
      .toBeVisible();
    await expect.element(screen.getByText("Checkout rewrite")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Open the lead's thread for Checkout rewrite" }).elements(),
    ).toHaveLength(0);
  });

  it("offers no changes to a client that may only read", async () => {
    const view = factoryView({
      projects: [factoryProject("Checkout rewrite", "running")],
      tasks: [factoryTask("Checkout rewrite", "Tax table", "failed")],
    });
    const { element } = body("tasks", view, READ_ONLY);
    await using screen = await render(
      <FactoryFrame pageView="tasks" onViewChange={() => {}} canStart={false} onStart={() => {}}>
        {element}
      </FactoryFrame>,
    );

    await expect.element(screen.getByText("Tax table")).toBeVisible();
    expect(screen.container.querySelector("button[aria-label^='Actions for']")).toBeNull();
    expect(screen.getByRole("button", { name: "Start project" }).elements()).toHaveLength(0);
  });

  it("opens complaints from the floor's trash can and tasks from its other stations", async () => {
    const view = factoryView({
      projects: [factoryProject("Checkout rewrite", "running")],
      tasks: [factoryTask("Checkout rewrite", "Gift wrap", "queued")],
      friction: [frictionReport("f1", "The build box was slow", "2026-12-18T20:00:00.000Z")],
    });
    const { element, onSelectView } = body("floor", view);
    await using screen = await render(element);

    await userEvent.click(screen.getByRole("button", { name: /^Complaints 1/ }));
    expect(onSelectView).toHaveBeenLastCalledWith("complaints");
    await userEvent.click(screen.getByRole("button", { name: /^Queued 1/ }));
    expect(onSelectView).toHaveBeenLastCalledWith("tasks");
  });

  it("links each review to its thread and shows a report's summary and path", async () => {
    const task = factoryTask("p", "Cart audit", "done", {
      kind: "other",
      brief: "Audit the cart.",
      addedAfterSplit: true,
      addedReason: "The split missed the old cart paths.",
    });
    const detail: FactoryTaskDetail = {
      task,
      attempts: [
        {
          id: FactoryAttemptId.make("attempt:1"),
          taskId: task.id,
          number: 1,
          workerThreadId: ThreadId.make("thread:worker"),
          workerModel: model("deepseek-v4-flash"),
          startedAt: "2026-12-18T20:00:00.000Z",
          endedAt: null,
          result: { kind: "report", summary: "Found 3 dead paths.", filePath: "/tmp/audit.md" },
          submittedAt: "2026-12-18T20:10:00.000Z",
        },
      ],
      verdicts: [
        {
          id: FactoryVerdictId.make("verdict:1"),
          taskId: task.id,
          attemptId: null,
          stage: "review",
          verdict: "approve",
          reasons: "The report covers every path.",
          reviewerThreadId: ThreadId.make("thread:reviewer"),
          reviewerModel: model("claude-opus-5-5"),
          recordedAt: "2026-12-18T20:20:00.000Z",
        },
      ],
      asks: [],
    };
    await using screen = await render(
      <FactoryTaskHistoryFrom
        environmentId={ENVIRONMENT_ID}
        task={task}
        detail={Atom.make(Effect.succeed(detail))}
      />,
    );

    await expect.element(screen.getByText("Found 3 dead paths.")).toBeVisible();
    await expect
      .element(screen.getByText("Added after the split: The split missed the old cart paths."))
      .toBeVisible();
    await expect.element(screen.getByText("/tmp/audit.md")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Reviewer's thread" }))
      .toHaveAttribute("href", "/environment%3Alocal/thread%3Areviewer");
  });

  it("reloads an open task's history when the live stream reports the task changed", async () => {
    const { server, atom } = historyServer();
    const first = factoryTask("p", "t", "in_review", { updatedAt: server.updatedAt });
    await using screen = await render(
      <FactoryTaskHistoryFrom environmentId={ENVIRONMENT_ID} task={first} detail={atom} />,
    );
    await expect.element(screen.getByText(`as of ${first.updatedAt}`)).toBeVisible();
    expect(server.loads).toBe(1);

    server.updatedAt = "2026-12-18T20:30:00.000Z";
    await screen.rerender(
      <FactoryTaskHistoryFrom
        environmentId={ENVIRONMENT_ID}
        task={{ ...first, updatedAt: server.updatedAt }}
        detail={atom}
      />,
    );
    await expect.element(screen.getByText("as of 2026-12-18T20:30:00.000Z")).toBeVisible();
    expect(server.loads).toBe(2);
  });

  it("lists complaints newest first with repeats folded together", async () => {
    const view = factoryView({
      friction: [
        frictionReport("f1", "Waited 40s for the build box.", "2026-12-18T20:00:00.000Z", {
          category: "waiting",
        }),
        frictionReport("f2", "The brief left out the repo path", "2026-12-18T20:05:00.000Z"),
        frictionReport("f3", "waited 95s for the build box", "2026-12-18T20:10:00.000Z", {
          category: "waiting",
          model: "deepseek-v4-flash",
          threadId: ThreadId.make("thread:worker"),
        }),
      ],
    });
    const { element } = body("complaints", view);
    await using screen = await render(element);

    const items = screen.getByRole("listitem");
    await expect.element(items.first().getByText("waited 95s for the build box")).toBeVisible();
    await expect.element(items.first().getByText("2 reports")).toBeVisible();
    await expect.element(items.nth(1).getByText("The brief left out the repo path")).toBeVisible();
    expect(items.all()).toHaveLength(2);
  });
});
