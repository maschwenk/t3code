import { useGT } from "gt-react";

import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Shows only when every machine in scope serves the factory; older servers drop its settings. */
export function FactoryRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.factory !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("agent-factory")}
      settingKeys={["factory"]}
      description={gt`Turn a finished design document into a project: a lead agent splits it into tasks, workers do them, and a reviewer from another model family checks each one. Only the decisions the lead can't settle reach you, as CTO mode cards.`}
      control={
        <ScopedSwitch
          settingKeys={["factory"]}
          checked={settings.factory.enabled}
          onCheckedChange={(checked) => updateSettings({ factory: { enabled: Boolean(checked) } })}
          aria-label={gt`Agent factory`}
        />
      }
    />
  );
}
