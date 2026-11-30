import Constants from "expo-constants";
import { Platform } from "react-native";
import { supportsAndroidAgentNotifications } from "./androidNotifications";

export function supportsAgentAwarenessPush() {
  return Platform.OS === "android"
    ? supportsAndroidAgentNotifications()
    : Platform.OS === "ios" && Constants.expoConfig?.extra?.iosPersonalTeamBuild !== true;
}

/**
 * A build signed by your own Apple team sits outside T3's APNs topic, so T3 Connect's relay
 * cannot alert it. Each connected computer sends its alerts itself with your APNs key instead.
 */
export function isDirectPushBuild(): boolean {
  return Platform.OS === "ios" && Constants.expoConfig?.extra?.directPush === true;
}
