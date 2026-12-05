import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: () => <div>Command output stream</div>,
}));

import { render } from "../../../test/render";
import { backgroundWorkNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("offers to open a subagent running in a linked environment", async () => {
  const remoteItemId = TurnItemId.make("subagent-item-1");
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={backgroundWorkNowItem({
        environmentId: EnvironmentId.make("mac"),
        threadId: ThreadId.make("parent"),
        tasks: [
          {
            taskId: "remote-task",
            itemId: remoteItemId,
            kind: "subagent",
            description: "Implement Anzen",
          },
        ],
        turnItems: [
          {
            id: remoteItemId,
            threadId: ThreadId.make("parent"),
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Implement Anzen",
            startedAt: null,
            completedAt: null,
            updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
            type: "subagent",
            subagentId: NodeId.make("subagent-1"),
            origin: "app_owned",
            driver: ProviderDriverKind.make("remote"),
            providerInstanceId: ProviderInstanceId.make("remote"),
            childThreadId: null,
            remoteChild: {
              environmentId: EnvironmentId.make("boat"),
              threadId: ThreadId.make("remote-child"),
              label: "Boat",
            },
            prompt: "",
            result: null,
          },
        ],
        stopDisabled: false,
        stopping: false,
        onStop: async () => undefined,
        onOpenThread: () => undefined,
      })}
    />,
  );
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Open subagent" }))
    .toBeVisible();
});
