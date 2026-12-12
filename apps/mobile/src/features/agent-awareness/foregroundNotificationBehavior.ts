import type { Notification, NotificationBehavior } from "expo-notifications";

import { extractAgentNotificationDeepLink } from "./notificationPayload";

const SHOW: NotificationBehavior = {
  shouldShowBanner: true,
  shouldShowList: true,
  shouldPlaySound: true,
  shouldSetBadge: false,
};

const SUPPRESS: NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

/**
 * `ceoEnvironmentOnScreen` is the environment whose CEO mode card view is open: its thread alerts
 * only repeat what the line already shows, so they stay quiet.
 */
export function foregroundNotificationBehavior(
  notification: Notification,
  deepLinkOnScreen: string | null,
  ceoEnvironmentOnScreen: string | null = null,
): NotificationBehavior {
  const target = extractAgentNotificationDeepLink({ notification });
  if (target !== null && target === deepLinkOnScreen) {
    return SUPPRESS;
  }
  if (
    target !== null &&
    ceoEnvironmentOnScreen !== null &&
    target.startsWith(`/threads/${encodeURIComponent(ceoEnvironmentOnScreen)}/`)
  ) {
    return SUPPRESS;
  }
  return SHOW;
}
