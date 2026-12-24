import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../../../state/preferences";
import { useAtomCommand } from "../../../../state/use-atom-command";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

export function BufoAppearanceSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferences);

  return (
    <SettingsSection title={gt({ context: "app header settings section" })`Header`}>
      <SettingsSwitchRow
        icon="face.smiling"
        label={gt`Bufo mode`}
        subtitle={gt`Bufos take the place of the ${{ product: "T3 Code" }} wordmark. A new set each launch.`}
        value={loaded && preferences.value.bufoMode === true}
        disabled={!loaded}
        onValueChange={(value) => void savePreferences({ bufoMode: value })}
      />
    </SettingsSection>
  );
}
