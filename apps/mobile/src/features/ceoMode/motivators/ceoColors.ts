import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";

/** Status colors with no theme token, picked per appearance like the connection dot's. */
export function useCeoColors() {
  const dark = useAppearancePreferences().themeAppearance === "dark";
  return {
    /** Working threads, as the thread list shows them. */
    fleet: dark ? "#7dd3fc" : "#0ea5e9",
    fleetGlow: dark ? "rgba(125, 211, 252, 0.38)" : "rgba(14, 165, 233, 0.32)",
    /** Allowance left at the reset: room for more threads. */
    room: dark ? "#34d399" : "#059669",
    roomGlow: dark ? "rgba(52, 211, 153, 0.18)" : "rgba(5, 150, 105, 0.12)",
    /** A combo running hot. */
    fire: dark ? "#fdba74" : "#ea580c",
    record: dark ? "#fbbf24" : "#d97706",
  };
}

export type CeoColors = ReturnType<typeof useCeoColors>;
