const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function testFlightExport(
  env: NodeJS.ProcessEnv,
  home: string,
  settings: Readonly<Record<string, string | undefined>> | undefined,
) {
  const options = {
    method: "app-store-connect",
    destination: "upload",
    teamID: env.T3CODE_IOS_TEAM_ID,
    manageAppVersionAndBuildNumber: false,
    uploadSymbols: true,
  };
  if (!settings) return { options: { ...options, signingStyle: "automatic" }, authentication: [] };

  function required(name: string, pattern = UUID) {
    const value = settings?.[name];
    if (!value || !pattern.test(value))
      throw new Error(`Missing or invalid ${name} in testflight.env`);
    return value;
  }

  const keyId = required("APPLE_API_KEY_ID", /^[A-Z0-9]{10}$/);
  const bundle = env.T3CODE_IOS_BUNDLE_ID;
  if (!bundle) throw new Error("Missing T3CODE_IOS_BUNDLE_ID in fork-release.env");
  return {
    options: {
      ...options,
      signingStyle: "manual",
      signingCertificate: "Apple Distribution",
      provisioningProfiles: {
        [bundle]: required("APP_PROFILE"),
        [`${bundle}.widgets`]: required("WIDGETS_PROFILE"),
        [`${bundle}.sharing`]: required("SHARING_PROFILE"),
        [`${bundle}.notification-service`]: required("NOTIFICATION_SERVICE_PROFILE"),
      },
    },
    authentication: [
      "-authenticationKeyPath",
      `${home}/.appstoreconnect/private_keys/AuthKey_${keyId}.p8`,
      "-authenticationKeyID",
      keyId,
      "-authenticationKeyIssuerID",
      required("APPLE_API_ISSUER"),
    ],
  };
}
