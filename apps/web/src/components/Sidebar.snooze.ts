import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { mSource, msg } from "gt-react";
import {
  pickSnoozePreset as pickSharedSnoozePreset,
  resolveSnoozePresets as resolveSharedSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { MessageResolver } from "../i18n/messages";
import { getFormattingLocale } from "../i18n/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { formatShortTimestamp } from "../timestampFormat";
import { toastManager } from "./ui/toast";
import { DEFAULT_SNOOZE_PRESETS, SnoozePresetSetting } from "@t3tools/contracts/settings";
import {
  resolveRepeatSnooze,
  snoozeLengthSetting,
  snoozePresetId,
} from "@t3tools/client-runtime/state/thread-settled";
import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";

export { snoozeWakeLabel, type SnoozePreset };

const LAST_SNOOZE_KEY = "t3code:last-snooze";

/** The snooze menu for a thread, from its environment's presets, read when the menu opens. */
export function resolveSnoozePresets(
  now: Date,
  timestampFormat: TimestampFormat,
  environmentId: EnvironmentId,
  resolve: MessageResolver = mSource,
): ReadonlyArray<SnoozePreset> {
  return resolveSharedSnoozePresets(now, snoozeOptions(timestampFormat, environmentId), resolve);
}

/** A shown menu choice as picked; see the shared `pickSnoozePreset`. */
export function pickSnoozePreset(
  shown: ReadonlyArray<SnoozePreset>,
  id: string,
  timestampFormat: TimestampFormat,
  environmentId: EnvironmentId,
  resolve: MessageResolver = mSource,
): SnoozePreset | undefined {
  const options = snoozeOptions(timestampFormat, environmentId);
  const picked = pickSharedSnoozePreset({ shown, id, now: new Date(), ...options, resolve });
  if (!picked) {
    toastManager.add({
      type: "warning",
      title: resolve(msg("Could not snooze thread")),
      description: resolve(msg("That snooze time has passed. Choose another time.")),
    });
    return undefined;
  }
  const setting = (options.presets ?? DEFAULT_SNOOZE_PRESETS).find(
    (candidate) => snoozePresetId(candidate) === id,
  );
  if (setting) rememberSnooze(setting);
  return picked;
}

export function rememberCustomSnooze(snoozedUntil: string, now: Date): void {
  const setting = snoozeLengthSetting(snoozedUntil, now);
  if (setting) rememberSnooze(setting);
}

/** The snooze shortcut repeats the last choice made in any snooze menu on this device. */
export function resolveShortcutSnooze(
  environmentId: EnvironmentId,
  resolve: MessageResolver = mSource,
): SnoozePreset | null {
  const presets = environmentSnoozePresets(environmentId);
  return resolveRepeatSnooze(
    readRememberedSnooze(),
    new Date(),
    { ...(presets ? { presets } : {}), locale: getFormattingLocale() },
    resolve,
  );
}

function rememberSnooze(setting: SnoozePresetSetting) {
  try {
    setLocalStorageItem(LAST_SNOOZE_KEY, setting, SnoozePresetSetting);
  } catch {
    // Storage can be full or blocked; the shortcut then keeps the previous choice.
  }
}

function readRememberedSnooze(): SnoozePresetSetting | null {
  try {
    return getLocalStorageItem(LAST_SNOOZE_KEY, SnoozePresetSetting);
  } catch {
    return null;
  }
}

function environmentSnoozePresets(environmentId: EnvironmentId) {
  return appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))?.snoozePresets;
}

function snoozeOptions(timestampFormat: TimestampFormat, environmentId: EnvironmentId) {
  const locale = getFormattingLocale();
  const presets = environmentSnoozePresets(environmentId);
  return {
    ...(presets ? { presets } : {}),
    formatTime: (date: Date) => formatShortTimestamp(date.toISOString(), timestampFormat, locale),
    locale,
  };
}
