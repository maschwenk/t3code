import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  getForegroundPermissionsAsync: vi.fn(),
  requestForegroundPermissionsAsync: vi.fn(),
  getLastKnownPositionAsync: vi.fn(),
  getCurrentPositionAsync: vi.fn(),
  reverseGeocodeAsync: vi.fn(),
}));
vi.mock("expo-location", () => ({ ...native, Accuracy: { High: 4 } }));

import { appAtomRegistry } from "./atom-registry";
import { deviceLocationAtom, refreshDeviceLocation } from "./device-location";

const reading = (latitude: number, timestamp: number) => ({
  coords: { latitude, longitude: -84.39, accuracy: 10 },
  timestamp,
});
const shown = () => appAtomRegistry.get(deviceLocationAtom);

beforeEach(() => {
  vi.useFakeTimers();
  appAtomRegistry.set(deviceLocationAtom, null);
  native.getForegroundPermissionsAsync.mockResolvedValue({ granted: true, canAskAgain: true });
  native.reverseGeocodeAsync.mockResolvedValue([
    {
      streetNumber: "55",
      street: "Trinity Ave SW",
      city: "Atlanta",
      region: "GA",
      postalCode: "30303",
      country: "United States",
    },
  ]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("offers the last known spot while a fresh reading is still being taken", async () => {
  const fresh = Promise.withResolvers<ReturnType<typeof reading>>();
  native.getLastKnownPositionAsync.mockResolvedValue(reading(33.1, 1_000));
  native.getCurrentPositionAsync.mockReturnValue(fresh.promise);

  const refresh = refreshDeviceLocation();
  await vi.waitFor(() => expect(shown()?.latitude).toBe(33.1));
  expect(shown()).toMatchObject({
    placeName: "Atlanta, GA",
    nearestAddress: "55 Trinity Ave SW, Atlanta, GA 30303, United States",
    measuredAt: 1_000,
  });

  fresh.resolve(reading(33.7, 2_000));
  await expect(refresh).resolves.toBe("granted");
  expect(shown()).toMatchObject({ latitude: 33.7, measuredAt: 2_000 });
});

it("gives up on a reading or address that never arrives, and reads again next time", async () => {
  native.getLastKnownPositionAsync.mockResolvedValue(reading(33.1, 1_000));
  native.getCurrentPositionAsync.mockReturnValue(new Promise(() => {}));
  native.reverseGeocodeAsync.mockReturnValue(new Promise(() => {}));

  const refresh = refreshDeviceLocation();
  await vi.advanceTimersByTimeAsync(20_000);
  await expect(refresh).resolves.toBe("granted");
  expect(shown()).toMatchObject({ latitude: 33.1, placeName: null, nearestAddress: null });

  native.getCurrentPositionAsync.mockResolvedValue(reading(33.7, 2_000));
  native.reverseGeocodeAsync.mockResolvedValue([]);
  await expect(refreshDeviceLocation()).resolves.toBe("granted");
  expect(shown()?.latitude).toBe(33.7);
});

it("forgets where the device was once access is turned off, without asking again", async () => {
  native.getLastKnownPositionAsync.mockResolvedValue(reading(33.1, 1_000));
  native.getCurrentPositionAsync.mockResolvedValue(reading(33.7, 2_000));
  await refreshDeviceLocation();
  expect(shown()).not.toBeNull();

  native.getForegroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
  await expect(refreshDeviceLocation()).resolves.toBe("denied");
  expect(shown()).toBeNull();
  expect(native.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
});

it("asks for access once on its own, and again only for the user", async () => {
  native.getForegroundPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: true });
  native.requestForegroundPermissionsAsync.mockResolvedValue({ granted: false });

  await expect(refreshDeviceLocation()).resolves.toBe("denied");
  await expect(refreshDeviceLocation()).resolves.toBe("denied");
  expect(native.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);

  await expect(refreshDeviceLocation({ byUser: true })).resolves.toBe("denied");
  expect(native.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(2);
});
