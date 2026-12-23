import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

import { takesNewThreadLocation } from "../../lib/newThreadLocation";
import { deviceLocationAtom, refreshDeviceLocation } from "../../state/device-location";
import { mobilePreferencesAtom } from "../../state/preferences";

/** The location a new thread will carry, or null when it carries none. */
export function useNewThreadLocation(draftText: string) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const location = useAtomValue(deviceLocationAtom);
  const [removed, setRemoved] = useState(false);
  const included =
    !removed &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.includeLocationInNewThreads !== false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the device's location while a draft that will carry it is open
  useEffect(() => {
    if (!included) return;
    void refreshDeviceLocation();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshDeviceLocation();
    });
    return () => subscription.remove();
  }, [included]);

  return {
    location: included && takesNewThreadLocation(draftText) ? location : null,
    remove: () => setRemoved(true),
  };
}
