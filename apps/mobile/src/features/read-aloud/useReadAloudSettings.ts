import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mobilePreferencesAtom } from "../../state/preferences";
import type { Preferences } from "../../persistence/mobile-preferences";

/** A phone with no saved provider keeps using the voice on each thread's environment. */
export function usesThreadVoice(preferences: Preferences): boolean {
  return preferences.readAloudUseThreadVoice ?? preferences.readAloud === undefined;
}

/** Selection and word highlighting only apply to the configured provider. */
export function useReadAloudSettings() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) && !usesThreadVoice(preferences.value)
    ? (preferences.value.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS)
    : DEFAULT_READ_ALOUD_SETTINGS;
}
