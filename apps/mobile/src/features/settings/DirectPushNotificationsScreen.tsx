import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Notifications from "expo-notifications";
import { getMessages, msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { Linking } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { makePermissionStatusAtom } from "../../lib/permissionStatusAtom";
import { runtime } from "../../lib/runtime";
import {
  type DirectPushComputerStatus,
  getDirectPushComputers,
  subscribeDirectPushComputers,
  syncDirectPushRegistrations,
} from "../agent-awareness/directPushRegistration";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const permissionAtom = makePermissionStatusAtom<"checking" | "granted" | "off">({
  label: "mobile:direct-push-notification-permission",
  initial: "checking",
  read: async () => {
    const result = await settlePromise(() => Notifications.getPermissionsAsync());
    return result._tag === "Success" && result.value.granted ? "granted" : "off";
  },
});

const STATUS_TEXT: Record<DirectPushComputerStatus, string | Msg> = {
  registering: msg("Registering this phone…"),
  sending: msg("Sends alerts to this phone"),
  ready: msg("Sends alerts once notifications are on"),
  "needs-key": msg`Run ${{ command: "`t3 push key`" }} on this computer to send alerts`,
  unsupported: msg`This computer's ${{ product: "T3 Code" }} can't send alerts directly`,
  failed: msg("Couldn't register. Retries when you reopen the app"),
};

async function openSystemSettings(title: string, message: string): Promise<void> {
  const m = await getMessages();
  Dialog.alert(title, message, [
    { text: m(msg("Cancel")), style: "cancel" },
    { text: m(msg("Open Settings")), onPress: () => void Linking.openSettings() },
  ]);
}

/** Notifications for builds signed by your own Apple team, which T3 Connect cannot alert. */
export function DirectPushNotificationsScreen() {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const permission = useAtomValue(permissionAtom);
  const setPermission = useAtomSet(permissionAtom);
  const computers = useSyncExternalStore(
    subscribeDirectPushComputers,
    getDirectPushComputers,
    getDirectPushComputers,
  );

  const enableNotifications = async () => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Notifications unavailable`,
          error instanceof Error ? error.message : gt`Could not request notification permission.`,
        );
      }
      return;
    }
    if (result.value.type === "granted") {
      setPermission("granted");
      await syncDirectPushRegistrations({ force: true });
      return;
    }
    setPermission("off");
    if (result.value.type === "denied" && !result.value.canAskAgain) {
      openSystemSettings(
        gt`Notifications disabled`,
        gt`Notifications were denied for this app. Open Settings to enable them.`,
      );
    }
  };

  const handleChange = (enabled: boolean) => {
    if (enabled) {
      void enableNotifications();
      return;
    }
    openSystemSettings(
      gt`Turn off notifications`,
      gt`iOS lets apps turn notifications on but not off. Open Settings to turn them off.`,
    );
  };

  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt`Agent activity`}>
          <SettingsSwitchRow
            icon="bell.badge"
            label={gt`Device Notifications`}
            subtitle={gt`Your computers send alerts straight to this phone with your ${{ product: "APNs" }} key`}
            disabled={permission === "checking"}
            value={permission === "granted"}
            onValueChange={handleChange}
          />
        </SettingsSection>
        <SettingsSection title={gt`Computers`}>
          {computers.size === 0 ? (
            <Text className="px-4 py-3 text-base text-foreground-muted">
              {permission === "granted"
                ? gt`Connect to a computer to get its alerts.`
                : gt`Turn on notifications, then connect to a computer to get its alerts.`}
            </Text>
          ) : (
            [...computers].map(([environmentId, computer]) => (
              <SettingsRow
                key={environmentId}
                icon="server.rack"
                label={computer.label}
                value={messages(STATUS_TEXT[computer.status])}
                valuePosition="below"
              />
            ))
          )}
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}
