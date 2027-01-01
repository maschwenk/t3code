import { useAtomValue } from "@effect/atom-react";
import {
  createHourlyCheck,
  fetchAppStoreUpdate,
  fetchTestFlightUpdate,
  type TestFlightUpdate,
  storePageUrl,
} from "@t3tools/client-runtime/app-store";
import * as Atom from "effect/reactivity/Atom";
import { requireNativeModule } from "expo";
import * as Application from "expo-application";
import { Platform } from "react-native";

import { subscribeAppActive } from "../../lib/appState";
import { useDeadlinePassed } from "../../lib/clock";
import { whenLaunchSettled } from "../../lib/launchSettled";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";

export const storePlatform = Platform.OS === "ios" ? "ios" : "android";

export const isIosFork =
  Platform.OS === "ios" && Application.applicationId === "com.maschwenk.t3code";

interface ForkCheck {
  readonly checkedAt: number;
  readonly failed: boolean;
  readonly update: TestFlightUpdate | null;
}

const forkCheckAtom = Atom.make<ForkCheck | null>(null).pipe(Atom.keepAlive);

export function useForkCheck() {
  const check = useAtomValue(forkCheckAtom);
  const expired = useDeadlinePassed(check?.update?.expiresAt ?? null);
  return check && expired ? { ...check, update: null } : check;
}

async function checkTestFlight() {
  const build = Application.nativeBuildVersion;
  if (build === null) return;
  try {
    const update = await fetchTestFlightUpdate(build, String(Platform.Version));
    appAtomRegistry.set(forkCheckAtom, { checkedAt: Date.now(), failed: false, update });
  } catch (error) {
    appAtomRegistry.set(forkCheckAtom, { checkedAt: Date.now(), failed: true, update: null });
    throw error;
  }
}

export function openTestFlight(): void {
  void tryOpenExternalUrl("itms-beta://beta.itunes.apple.com/v1/app/6833945008").then((opened) => {
    if (!opened) void tryOpenExternalUrl("https://testflight.apple.com/v1/app/6833945008");
  });
}

/** The newer store release this device can install, or null. */
export const storeUpdateAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:store-update"),
);

async function readStoreUpdate(): Promise<string | null> {
  if (Platform.OS === "android") {
    const playStore = requireNativeModule<{ readVersionCode: () => Promise<number | null> }>(
      "T3StoreUpdate",
    );
    const versionCode = await playStore.readVersionCode();
    return versionCode === null ? null : String(versionCode);
  }
  // The binary's own version: an over-the-air update can change the one in the Expo config.
  const { applicationId, nativeApplicationVersion } = Application;
  if (applicationId === null || nativeApplicationVersion === null) return null;
  return fetchAppStoreUpdate({
    bundleId: applicationId,
    appVersion: nativeApplicationVersion,
    osVersion: String(Platform.Version),
  });
}

export function installStoreUpdateChecks(): () => void {
  const check = createHourlyCheck(async () => {
    if (isIosFork) return checkTestFlight();
    appAtomRegistry.set(storeUpdateAtom, await readStoreUpdate());
  });
  const checkAfterLaunch = () => void whenLaunchSettled().then(check);
  checkAfterLaunch();
  return subscribeAppActive(checkAfterLaunch);
}

export function openStorePage(): void {
  void tryOpenExternalUrl(storePageUrl(storePlatform));
}
