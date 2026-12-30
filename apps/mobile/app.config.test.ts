import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  // app.config.ts copies these into process.env, which would turn an unset key into "undefined".
  loadRepoEnv: () =>
    Object.fromEntries(
      [
        "APP_VARIANT",
        "T3CODE_IOS_TEAM_ID",
        "T3CODE_IOS_BUNDLE_ID",
        "T3CODE_EAS_PROJECT_ID",
        "T3CODE_EAS_OWNER",
        "T3CODE_MOBILE_UPDATE_CHANNEL",
      ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
  // T3's relay pushes to these bundles, so the T3 Connect notification settings stay.
  expect(config.extra?.directPush).toBe(false);
});

it("signs a full build for another team only when its team and bundle are both set", async () => {
  vi.stubEnv("T3CODE_IOS_TEAM_ID", "ABCDE12345");
  vi.stubEnv("T3CODE_IOS_BUNDLE_ID", "com.example.t3code");
  const config = await loadConfig("production");
  expect(config.ios?.appleTeamId).toBe("ABCDE12345");
  expect(config.ios?.bundleIdentifier).toBe("com.example.t3code");
  expect(JSON.stringify(config.plugins)).toContain('"groupIdentifier":"group.com.example.t3code"');
  // iOS saves to the first group. Builds before December 24 saved sign-ins there, so it stays first.
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.t3tools.t3code",
    "$(AppIdentifierPrefix)com.example.t3code",
  ]);
  // It installs beside the store app, so it can't share its name and icon.
  expect(config.name).toBe("T3 Fork");
  expect(config.ios?.icon).toContain("nightly");
  // T3's relay can't push to another team's bundle, so the computers send alerts themselves.
  expect(config.extra?.directPush).toBe(true);

  vi.stubEnv("T3CODE_IOS_BUNDLE_ID", "");
  await expect(loadConfig("production")).rejects.toThrow("T3CODE_IOS_TEAM_ID");
});

it("takes over-the-air updates from a fork's own EAS project and channel", async () => {
  const t3 = await loadConfig("production");
  expect(t3.owner).toBe("pingdotgg");
  expect(t3.updates?.url).toBe(`https://u.expo.dev/${t3.extra?.eas?.projectId}`);
  expect(t3.updates?.requestHeaders).toBeUndefined();

  vi.stubEnv("T3CODE_EAS_PROJECT_ID", "00000000-0000-4000-8000-000000000000");
  vi.stubEnv("T3CODE_EAS_OWNER", "fork-owner");
  vi.stubEnv("T3CODE_MOBILE_UPDATE_CHANNEL", "production");
  const fork = await loadConfig("production");
  // eas update publishes to the project the owner, project ID and update URL all name.
  expect(fork.owner).toBe("fork-owner");
  expect(fork.extra?.eas?.projectId).toBe("00000000-0000-4000-8000-000000000000");
  expect(fork.updates?.url).toBe("https://u.expo.dev/00000000-0000-4000-8000-000000000000");
  expect(fork.updates?.requestHeaders).toEqual({ "expo-channel-name": "production" });

  vi.stubEnv("T3CODE_EAS_OWNER", "");
  await expect(loadConfig("production")).rejects.toThrow("T3CODE_EAS_OWNER");
});
