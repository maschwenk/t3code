import { expect, it } from "vite-plus/test";

import { testFlightExport } from "./fork-testflight.ts";

const env = { T3CODE_IOS_TEAM_ID: "TEAM123456", T3CODE_IOS_BUNDLE_ID: "com.example.app" };
const settings = {
  APPLE_API_KEY_ID: "ABC1234567",
  APPLE_API_ISSUER: "11111111-1111-1111-1111-111111111111",
  APP_PROFILE: "22222222-2222-2222-2222-222222222222",
  WIDGETS_PROFILE: "33333333-3333-3333-3333-333333333333",
  SHARING_PROFILE: "44444444-4444-4444-4444-444444444444",
  NOTIFICATION_SERVICE_PROFILE: "55555555-5555-5555-5555-555555555555",
};

it("uses the matching App Store profile for every target and keeps upload credentials out of the plist", () => {
  const { options, authentication } = testFlightExport(env, "/home/release", settings);
  expect(options).toEqual({
    method: "app-store-connect",
    destination: "upload",
    teamID: env.T3CODE_IOS_TEAM_ID,
    manageAppVersionAndBuildNumber: false,
    uploadSymbols: true,
    signingStyle: "manual",
    signingCertificate: "Apple Distribution",
    provisioningProfiles: {
      "com.example.app": settings.APP_PROFILE,
      "com.example.app.widgets": settings.WIDGETS_PROFILE,
      "com.example.app.sharing": settings.SHARING_PROFILE,
      "com.example.app.notification-service": settings.NOTIFICATION_SERVICE_PROFILE,
    },
  });
  expect(authentication).toEqual([
    "-authenticationKeyPath",
    "/home/release/.appstoreconnect/private_keys/AuthKey_ABC1234567.p8",
    "-authenticationKeyID",
    settings.APPLE_API_KEY_ID,
    "-authenticationKeyIssuerID",
    settings.APPLE_API_ISSUER,
  ]);
});

it("uses the signed-in Xcode account only when the local settings file is absent", () => {
  const automatic = testFlightExport(env, "/home/release", undefined);
  expect(automatic.options.signingStyle).toBe("automatic");
  expect(automatic.options).not.toHaveProperty("provisioningProfiles");
  expect(automatic.authentication).toEqual([]);
  expect(() =>
    testFlightExport(env, "/home/release", { ...settings, SHARING_PROFILE: "" }),
  ).toThrow("SHARING_PROFILE");
  expect(() =>
    testFlightExport(env, "/home/release", { ...settings, APPLE_API_KEY_ID: "../other" }),
  ).toThrow("APPLE_API_KEY_ID");
});
