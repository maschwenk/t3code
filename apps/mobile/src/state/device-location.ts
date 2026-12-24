import type { MeasuredLocation } from "@t3tools/shared/locationContext";
import * as Atom from "effect/reactivity/Atom";
import type { LocationObject } from "expo-location";

import { beginForegroundHandoff } from "../lib/foreground-handoff";
import { describePlace } from "../lib/placeDescription";
import { appAtomRegistry } from "./atom-registry";

const FIX_TIMEOUT_MS = 15_000;
const PLACE_TIMEOUT_MS = 5_000;

export interface DeviceLocation extends MeasuredLocation {
  readonly placeName: string | null;
}

export type DeviceLocationAccess = "granted" | "denied" | "unavailable";

/** The best reading so far. Kept in memory only, and dropped when access is turned off. */
export const deviceLocationAtom = Atom.make<DeviceLocation | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:device-location"),
);

type LocationModule = typeof import("expo-location");

/** Android never settles a reading it can't get, such as indoors without network location. */
function within<T>(work: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  return Promise.race([work.catch(() => null), timeout]).finally(() => clearTimeout(timer));
}

let askedUnprompted = false;

/** Android lets an app ask again after a refusal, so only the user's own request may repeat it. */
async function requestAccess(module: LocationModule, byUser: boolean): Promise<boolean> {
  const current = await module.getForegroundPermissionsAsync();
  if (current.granted || !current.canAskAgain || (askedUnprompted && !byUser)) {
    return current.granted;
  }
  askedUnprompted = true;
  const endHandoff = beginForegroundHandoff();
  try {
    return (await module.requestForegroundPermissionsAsync()).granted;
  } finally {
    endHandoff();
  }
}

async function locate(module: LocationModule, reading: LocationObject): Promise<DeviceLocation> {
  const { latitude, longitude, accuracy } = reading.coords;
  const addresses = await within(
    module.reverseGeocodeAsync({ latitude, longitude }),
    PLACE_TIMEOUT_MS,
  );
  const address = addresses?.[0];
  return {
    latitude,
    longitude,
    accuracyMeters: accuracy,
    measuredAt: reading.timestamp,
    ...(address ? describePlace(address) : { placeName: null, nearestAddress: null }),
  };
}

async function readDeviceLocation(byUser: boolean): Promise<DeviceLocationAccess> {
  try {
    const module = await import("expo-location");
    if (!(await requestAccess(module, byUser))) {
      appAtomRegistry.set(deviceLocationAtom, null);
      return "denied";
    }
    const lastKnown = await module.getLastKnownPositionAsync();
    const showLastKnown = async () => {
      if (!lastKnown) return;
      const located = await locate(module, lastKnown);
      const shown = appAtomRegistry.get(deviceLocationAtom);
      if (!shown || shown.measuredAt < located.measuredAt) {
        appAtomRegistry.set(deviceLocationAtom, located);
      }
    };
    const [, current] = await Promise.all([
      showLastKnown(),
      within(
        module.getCurrentPositionAsync({
          accuracy: module.Accuracy.High,
          // Closing Android's dialog resumes the app, which reads again and would reopen it.
          mayShowUserSettingsDialog: false,
        }),
        FIX_TIMEOUT_MS,
      ),
    ]);
    if (current) appAtomRegistry.set(deviceLocationAtom, await locate(module, current));
    return appAtomRegistry.get(deviceLocationAtom) ? "granted" : "unavailable";
  } catch {
    return "unavailable";
  }
}

let refreshing: Promise<DeviceLocationAccess> | null = null;

/** Asks for access the first time. Callers never wait on this to send a message. */
export function refreshDeviceLocation(
  options: { readonly byUser?: boolean } = {},
): Promise<DeviceLocationAccess> {
  refreshing ??= readDeviceLocation(options.byUser === true).finally(() => {
    refreshing = null;
  });
  return refreshing;
}
