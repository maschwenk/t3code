import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect } from "react";
import { AppState } from "react-native";

import { takesNewThreadLocation } from "../../lib/newThreadLocation";
import { deviceLocationAtom, refreshDeviceLocation } from "../../state/device-location";
import { mobilePreferencesAtom } from "../../state/preferences";
import { updateComposerDraftSettings, useComposerDraft } from "../../state/use-composer-drafts";

/** The location a new thread will carry, or null when it carries none. */
export function useNewThreadLocation(draftKey: string | null) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const location = useAtomValue(deviceLocationAtom);
  const draft = useComposerDraft(draftKey);
  const included =
    draftKey !== null &&
    draft.excludeLocation !== true &&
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
    location: included && takesNewThreadLocation(draft.text) ? location : null,
    remove: () => {
      if (draftKey !== null) updateComposerDraftSettings(draftKey, { excludeLocation: true });
    },
  };
}
