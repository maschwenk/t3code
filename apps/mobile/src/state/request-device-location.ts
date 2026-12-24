import { getMessages, msg } from "gt-react-native";
import { Linking } from "react-native";

import * as Dialog from "../components/ui/Dialog";
import { appAtomRegistry } from "./atom-registry";
import { deviceLocationAtom, refreshDeviceLocation, type DeviceLocation } from "./device-location";

const RECENT_READING_MS = 60_000;

/** Reads the location because the user asked for it, so a refusal or failure is worth an alert. */
export async function requestDeviceLocation(): Promise<DeviceLocation | null> {
  const held = appAtomRegistry.get(deviceLocationAtom);
  if (held && Date.now() - held.measuredAt < RECENT_READING_MS) return held;
  const access = await refreshDeviceLocation({ byUser: true });
  if (access === "denied") {
    const m = await getMessages();
    Dialog.alert(
      m(msg("Location access is off")),
      m(msg("Turn on location access for this app in Settings to share where you are.")),
      [
        { text: m(msg("Cancel")), style: "cancel" },
        { text: m(msg("Open Settings")), onPress: () => void Linking.openSettings() },
      ],
    );
    return null;
  }
  const location = appAtomRegistry.get(deviceLocationAtom);
  if (!location) {
    const m = await getMessages();
    Dialog.alert(m(msg("Could not find your location")), m(msg("Try again.")));
  }
  return location;
}
