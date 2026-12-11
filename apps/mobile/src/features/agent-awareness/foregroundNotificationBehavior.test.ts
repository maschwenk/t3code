import type { Notification } from "expo-notifications";
import { describe, expect, it } from "vite-plus/test";

import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";

const alertFor = (environmentId: string, threadId: string) =>
  ({
    request: { identifier: "alert-1", content: { data: { environmentId, threadId } } },
  }) as unknown as Notification;

describe("foreground alerts while CEO mode is open", () => {
  it("keeps a finished thread's alert quiet when its machine's card view is open", () => {
    const behavior = foregroundNotificationBehavior(
      alertFor("office mac", "thread-1"),
      null,
      "office mac",
    );

    expect(behavior.shouldShowBanner).toBe(false);
    expect(behavior.shouldPlaySound).toBe(false);
  });

  it("still shows alerts from another machine, and every alert once the card view closes", () => {
    expect(
      foregroundNotificationBehavior(alertFor("laptop", "thread-1"), null, "office mac")
        .shouldShowBanner,
    ).toBe(true);
    expect(
      foregroundNotificationBehavior(alertFor("office mac", "thread-1"), null, null)
        .shouldShowBanner,
    ).toBe(true);
  });
});
