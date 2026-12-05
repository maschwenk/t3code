import { EnvironmentId, ProviderDriverKind, UsageLimitSourceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

describe("UsageLimitsPooled hub accounts", () => {
  it("shows a rate-limited account's last reading with an out-of-date warning", async () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const weekly = {
      id: "seven_day",
      kind: "weekly",
      label: "Weekly",
      windowDurationMins: 7 * 24 * 60,
      resetsAt: "2026-10-27T16:00:00.000Z",
    } as const;
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("pool"),
                kind: "cliproxy" as const,
                label: "Claude Pool",
                checkedAt,
                accounts: [
                  {
                    id: "fresh.json",
                    driver: claude,
                    email: "fresh@example.com",
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 20 }] },
                  },
                  {
                    id: "kept.json",
                    driver: claude,
                    email: "kept@example.com",
                    usageLimits: {
                      checkedAt: "2026-10-25T15:48:00.000Z",
                      windows: [{ ...weekly, usedPercent: 66 }],
                      unavailable: {
                        reason: "probeFailed" as const,
                        message: "The provider rate-limited the hub request (HTTP 429).",
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByRole("button", { name: /34% left.*out of date/ }))
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Claude Pool: The provider rate-limited the hub request (HTTP 429). Showing the reading from 12m ago; it may be out of date.",
        ),
      )
      .toBeVisible();
  });
});
