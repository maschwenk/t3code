import { requireOptionalNativeModule } from "expo";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform } from "react-native";

import { SettingsRow } from "../../components/SettingsRow";
import { SettingsSection } from "../../components/SettingsSection";

type RailBlurMode = "hide" | "verticalBar" | "trait" | "appearance" | "off";

type NativeRailBlur = {
  railBlurMode(): string;
  setRailBlurMode(mode: RailBlurMode): void;
  railBlurStatus(): string;
};

const MODES: ReadonlyArray<{ readonly mode: RailBlurMode; readonly label: string }> = [
  { mode: "hide", label: msg("Hide the blur layer (current fix)") },
  { mode: "verticalBar", label: msg("Ask iOS to redo the rail") },
  { mode: "trait", label: msg("Nudge a display trait") },
  { mode: "appearance", label: msg("Reapply the bar styles") },
  { mode: "off", label: msg("No fix (shows the bug)") },
];

function isNativeRailBlur(module: Partial<NativeRailBlur> | null): module is NativeRailBlur {
  return (
    typeof module?.railBlurMode === "function" &&
    typeof module.setRailBlurMode === "function" &&
    typeof module.railBlurStatus === "function"
  );
}

// Builds without these functions (older native code under a newer update) show nothing.
const nativeModule =
  Platform.OS === "ios"
    ? requireOptionalNativeModule<Partial<NativeRailBlur>>("T3NativeControls")
    : null;
const native = isNativeRailBlur(nativeModule) ? nativeModule : null;

/** Picks how the app handles the folded iPhone Duo's blurred rail buttons. */
export function DuoRailExperimentSection() {
  const gt = useGT();
  const m = useMessages();
  const [mode, setMode] = useState(() => native?.railBlurMode() ?? "hide");
  const [status, setStatus] = useState(() => native?.railBlurStatus() ?? "");
  if (!native) return null;

  return (
    <SettingsSection title={gt`Duo rail experiment`}>
      {MODES.map((option) => (
        <SettingsRow
          key={option.mode}
          icon={option.mode === mode ? "checkmark.circle.fill" : "circle.dashed"}
          label={m(option.label)}
          onPress={() => {
            native.setRailBlurMode(option.mode);
            setMode(option.mode);
          }}
        />
      ))}
      <SettingsRow
        icon="arrow.clockwise"
        label={gt`Last check (tap to refresh)`}
        value={status || gt`No check yet`}
        valuePosition="below"
        onPress={() => setStatus(native.railBlurStatus())}
      />
    </SettingsSection>
  );
}
