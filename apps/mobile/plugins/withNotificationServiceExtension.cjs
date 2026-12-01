"use strict";

// Adds the Notification Service Extension that gives each direct push alert its own quick-reply
// buttons (targets/notification-service). Only builds signed by a fork's own team get direct
// pushes, so only they get the extension.

const fs = require("fs");
const path = require("path");
const { withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const TARGET_NAME = "T3NotificationService";
const SOURCE_DIRECTORY = path.join(__dirname, "..", "targets", "notification-service");
// The plist name is unique: a shared "Info.plist" path makes node-xcode reuse another target's
// file reference, which Xcode reports as a malformed project.
const INFO_PLIST = `${TARGET_NAME}-Info.plist`;
const SOURCE_FILES = ["NotificationService.swift", INFO_PLIST];

function withExtensionFiles(config) {
  return withDangerousMod(config, [
    "ios",
    (cfg) => {
      const directory = path.join(cfg.modRequest.platformProjectRoot, TARGET_NAME);
      fs.mkdirSync(directory, { recursive: true });
      for (const file of SOURCE_FILES) {
        fs.copyFileSync(path.join(SOURCE_DIRECTORY, file), path.join(directory, file));
      }
      return cfg;
    },
  ]);
}

function withExtensionTarget(config, { bundleIdentifier, appleTeamId, deploymentTarget }) {
  return withXcodeProject(config, (cfg) => {
    const project = cfg.modResults;
    if (project.pbxTargetByName(TARGET_NAME)) return cfg;

    const group = project.addPbxGroup(SOURCE_FILES, TARGET_NAME, TARGET_NAME);
    const { firstProject } = project.getFirstProject();
    project.addToPbxGroup(group.uuid, firstProject.mainGroup);

    // addTarget assumes these sections exist; a project without other dependencies lacks them.
    const objects = project.hash.project.objects;
    objects.PBXTargetDependency ??= {};
    objects.PBXContainerItemProxy ??= {};

    const target = project.addTarget(TARGET_NAME, "app_extension", TARGET_NAME, bundleIdentifier);
    project.addBuildPhase(
      ["NotificationService.swift"],
      "PBXSourcesBuildPhase",
      "Sources",
      target.uuid,
    );
    project.addBuildPhase([], "PBXResourcesBuildPhase", "Resources", target.uuid);
    project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", target.uuid);

    const marketingVersion = cfg.ios?.version ?? cfg.version ?? "1.0";
    const configurations = project.pbxXCBuildConfigurationSection();
    for (const configuration of Object.values(configurations)) {
      if (configuration?.buildSettings?.PRODUCT_NAME !== `"${TARGET_NAME}"`) continue;
      Object.assign(configuration.buildSettings, {
        INFOPLIST_FILE: `${TARGET_NAME}/${INFO_PLIST}`,
        PRODUCT_BUNDLE_IDENTIFIER: `"${bundleIdentifier}"`,
        DEVELOPMENT_TEAM: appleTeamId,
        CODE_SIGN_STYLE: "Automatic",
        IPHONEOS_DEPLOYMENT_TARGET: deploymentTarget,
        TARGETED_DEVICE_FAMILY: `"1,2"`,
        SWIFT_VERSION: "5.0",
        // The release script overrides CURRENT_PROJECT_VERSION for every target at archive time,
        // so the extension's build number always matches the app's.
        CURRENT_PROJECT_VERSION: "1",
        MARKETING_VERSION: marketingVersion,
        APPLICATION_EXTENSION_API_ONLY: "YES",
      });
    }
    project.addTargetAttribute("DevelopmentTeam", appleTeamId, target);
    return cfg;
  });
}

module.exports = function withNotificationServiceExtension(config, options) {
  return withExtensionTarget(withExtensionFiles(config), options);
};
