import {
  EnvironmentId,
  type FactoryCreateProjectInput,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FactoryBody, type FactoryPageView } from "./FactoryPage";
import { FactoryStartProjectDialog } from "./FactoryStartProjectDialog";
import {
  TARGET_PROJECT_ID,
  factoryProject,
  factoryTask,
  factoryView,
  frictionReport,
  model,
  pullRequestResult,
} from "./factoryBoard.testData";

const ENVIRONMENT_ID = EnvironmentId.make("environment:local");

function body(pageView: FactoryPageView, view: ReturnType<typeof factoryView>) {
  const onProjectAction = vi.fn();
  const onTaskAction = vi.fn();
  const element = (
    <FactoryBody
      environmentId={ENVIRONMENT_ID}
      pageView={pageView}
      view={view}
      maxWorkers={8}
      targetProjects={[{ id: TARGET_PROJECT_ID, title: "Shop" }]}
      onStart={() => {}}
      onOpenNeedsYou={() => {}}
      onShowTasks={() => {}}
      onProjectAction={onProjectAction}
      onTaskAction={onTaskAction}
    />
  );
  return { element, onProjectAction, onTaskAction };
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
    await expect.element(start).toBeEnabled();
    await userEvent.keyboard("{Enter}");

    expect(onStart).toHaveBeenCalledWith({
      document: { kind: "file", location: "~/plans/checkout.md" },
      projectId: TARGET_PROJECT_ID,
      title: "Checkout rewrite",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows each task's state, pull request, checks and review, and offers only valid moves", async () => {
    const view = factoryView({
      projects: [factoryProject("Checkout rewrite", "running")],
      tasks: [
        factoryTask("Checkout rewrite", "Queue the coupons", "queued", { ordinal: 0 }),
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
      ],
    });
    const { element, onTaskAction } = body("tasks", view);
    await using screen = await render(element);

    const row = (key: string) => screen.container.querySelector(`[data-factory-task='${key}']`);
    await expect.element(screen.getByText("Waiting for checks")).toBeVisible();
    expect(row("Split the cart")?.textContent).toContain("#12");
    expect(row("Split the cart")?.textContent).toContain("0123456");
    expect(row("Split the cart")?.textContent).toContain("Checks running");
    expect(row("Price rounding")?.textContent).toContain("Checks passed");
    expect(row("Price rounding")?.textContent).toContain("Rounds half down for negative totals.");
    expect(row("Price rounding")?.textContent).toContain("1 rejection");
    // An agent-written link that is not a web address is never rendered as a link.
    expect(row("Receipt email")?.querySelector("a[href^='javascript']")).toBeNull();
    await expect
      .element(screen.getByRole("link", { name: "Open the reviewer's thread for Receipt email" }))
      .toBeVisible();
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
