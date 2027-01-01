import { expect, it } from "vite-plus/test";

import {
  nextPhoneAction,
  releaseEnvironment,
  shouldBuild,
  testFlightStatus,
} from "./mobile-fork-release.ts";

it("builds and publishes from the release file, not the shell's app-config variables", () => {
  const env = releaseEnvironment(
    {
      PATH: "/usr/bin",
      EXPO_TOKEN: "robot-token",
      // A T3 Code shell exports these; in the config they would change the fingerprint.
      T3CODE_RELAY_URL: "https://relay.shell.example",
      T3CODE_MOBILE_VERSION: "9.0.0",
      EXPO_PUBLIC_OTLP_TRACES_URL: "https://traces.example",
      APP_VARIANT: "development",
      T3_SHOWCASE_CAPTURE_BUILD: "1",
    },
    "APP_VARIANT=production\nT3CODE_RELAY_URL=https://relay.example\n",
  );
  expect(env).toEqual({
    PATH: "/usr/bin",
    EXPO_TOKEN: "robot-token",
    T3CODE_IGNORE_ENV_FILES: "1",
    EXPO_NO_DOTENV: "1",
    APP_VARIANT: "production",
    T3CODE_RELAY_URL: "https://relay.example",
  });
});

it("stops after three failed phone builds unless prebuild made no workspace", () => {
  const failed = (count: number) => ({ commit: "abc", count, lastAt: "2026-12-01T03:00:00.000Z" });
  expect(shouldBuild(undefined, "abc", Date.parse("2026-12-01T03:01:00Z"))).toBe(true);
  expect(shouldBuild(failed(1), "abc", Date.parse("2026-12-01T03:30:00Z"))).toBe(false);
  expect(shouldBuild(failed(1), "abc", Date.parse("2026-12-01T04:00:00Z"))).toBe(true);
  expect(shouldBuild(failed(3), "abc", Date.parse("2026-12-02T03:00:00Z"))).toBe(false);
  // A repaired Mac can recover without a new commit if Xcode never got a workspace.
  const missingWorkspace = { ...failed(3), missingWorkspace: true };
  expect(shouldBuild(missingWorkspace, "abc", Date.parse("2026-12-02T02:59:59Z"))).toBe(false);
  expect(shouldBuild(missingWorkspace, "abc", Date.parse("2026-12-02T03:00:00Z"))).toBe(true);
  // A new commit on main starts over.
  expect(shouldBuild(failed(3), "def", Date.parse("2026-12-01T03:01:00Z"))).toBe(true);
});

it("replaces only an older build on the phone, and only once the phone is locked", () => {
  const locked = () => true;
  const inUse = () => false;
  expect(nextPhoneAction(null, "202612010243", locked)).toBe("unreachable");
  expect(nextPhoneAction("202611251726", "202612010243", locked)).toBe("install");
  expect(nextPhoneAction("202611251726", "202612010243", inUse)).toBe("wait-for-lock");
  // The same build from TestFlight is current, or the Mac and TestFlight swap it back and forth.
  expect(nextPhoneAction("202612010243", "202612010243", locked)).toBe("current");
  // A newer test build from a branch stays until main ships a newer native build.
  expect(nextPhoneAction("202612020900", "202612010243", locked)).toBe("current");
  // A deleted app stays deleted.
  expect(nextPhoneAction("", "202612010243", locked)).toBe("absent");
});

it("announces only the matching build after Apple opens internal testing", () => {
  const target = "202612281614";
  const attributes = {
    version: target,
    processingState: "VALID",
    expired: false,
    expirationDate: "2027-03-28T16:14:00Z",
    minOsVersion: "18.1",
  };
  const response = (state: string, overrides = {}) =>
    "200\n" +
    JSON.stringify({
      data: [
        {
          attributes: { ...attributes, ...overrides },
          relationships: { buildBetaDetail: { data: { id: "ours" } } },
        },
      ],
      included: [
        {
          type: "buildBetaDetails",
          id: "another",
          attributes: { internalBuildState: "IN_BETA_TESTING" },
        },
        { type: "buildBetaDetails", id: "ours", attributes: { internalBuildState: state } },
      ],
    });
  const ready = "IN_BETA_TESTING";
  expect(testFlightStatus(target, response("READY_FOR_BETA_TESTING"))).toBe("unavailable");
  expect(testFlightStatus(target, response(ready, { expired: true }))).toBe("unavailable");
  expect(testFlightStatus(target, response(ready, { processingState: "PROCESSING" }))).toBe(
    "unavailable",
  );
  expect(testFlightStatus("202612281615", response(ready))).toBe("unavailable");
  expect(testFlightStatus(target, response(ready))).toBe(
    `${target}/18.1/${Date.parse(attributes.expirationDate)}`,
  );
  expect(() => testFlightStatus(target, "503\n{}")).toThrow();
});
