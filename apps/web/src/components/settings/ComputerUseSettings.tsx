import { useGT } from "gt-react";

import { DraftInput } from "../ui/draft-input";
import { useSearchableSetting } from "./settingsSearch";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function ComputerUseSettings() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsSection id="computer-use" title={gt`Computer use`}>
      <SettingsRow
        {...searchableSetting("agent-computer-access")}
        serverScoped
        settingKeys={["enableAgentComputerAccess"]}
        description={gt`Let agents operate allowed macOS apps on this machine, also when you connect remotely. They work in the background with an agent cursor. Needs macOS Accessibility permission.`}
        control={
          <ScopedSwitch
            settingKeys={["enableAgentComputerAccess"]}
            checked={settings.enableAgentComputerAccess}
            aria-label={gt`Agent computer access`}
            onCheckedChange={(checked) =>
              updateSettings({ enableAgentComputerAccess: Boolean(checked) })
            }
          />
        }
      />
      <SettingsRow
        {...searchableSetting("computer-all-apps")}
        serverScoped
        settingKeys={["computerUseAllowAllApps"]}
        description={gt`Let agents open, read and control any macOS app on this environment's machine, including newly installed apps. No per-app approval is needed. Turn this off to use the app list below.`}
        control={
          <ScopedSwitch
            settingKeys={["computerUseAllowAllApps"]}
            checked={settings.computerUseAllowAllApps}
            aria-label={gt`Allow all computer apps`}
            onCheckedChange={(checked) =>
              updateSettings({ computerUseAllowAllApps: Boolean(checked) })
            }
          />
        }
      />
      <SettingsRow
        {...searchableSetting("computer-allowed-apps")}
        serverScoped
        settingKeys={["computerUseAllowedApps"]}
        description={gt`Used when Allow all computer apps is off. Enter exact app names, separated by commas. An empty list permits no apps.`}
        control={
          <DraftInput
            aria-label={gt`Allowed computer apps`}
            disabled={settings.computerUseAllowAllApps}
            value={settings.computerUseAllowedApps.join(", ")}
            placeholder={gt`Calculator, TextEdit`}
            onCommit={(value) =>
              updateSettings({
                computerUseAllowedApps: [
                  ...new Set(
                    value
                      .split(",")
                      .map((name) => name.trim())
                      .filter(Boolean),
                  ),
                ],
              })
            }
          />
        }
      />
      <SettingsRow
        {...searchableSetting("computer-screen-capture")}
        serverScoped
        settingKeys={["enableComputerScreenCapture"]}
        description={gt`Let agents capture a window of an allowed app, even behind other windows. Both this switch and macOS Screen Recording permission must be enabled. Keep this off for text-only control.`}
        control={
          <ScopedSwitch
            settingKeys={["enableComputerScreenCapture"]}
            checked={settings.enableComputerScreenCapture}
            aria-label={gt`Allow computer screen captures`}
            onCheckedChange={(checked) =>
              updateSettings({ enableComputerScreenCapture: Boolean(checked) })
            }
          />
        }
      />
      <SettingsRow
        {...searchableSetting("computer-pointer-takeover")}
        serverScoped
        settingKeys={["enableComputerPointerTakeover"]}
        description={gt`For the rare control that ignores background input, an agent may use your real pointer for one gesture after you idle a few seconds, then restore your pointer and front app. If you're active, it asks.`}
        control={
          <ScopedSwitch
            settingKeys={["enableComputerPointerTakeover"]}
            checked={settings.enableComputerPointerTakeover}
            aria-label={gt`Let agents briefly take over the pointer when you're idle`}
            onCheckedChange={(checked) =>
              updateSettings({ enableComputerPointerTakeover: Boolean(checked) })
            }
          />
        }
      />
    </SettingsSection>
  );
}
