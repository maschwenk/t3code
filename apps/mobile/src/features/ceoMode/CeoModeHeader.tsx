import type { CeoFleetStats, CeoLine } from "@t3tools/contracts/ceoMode";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { CEO_VIEW_MODES, type CeoViewMode } from "../../lib/ceoViewMode";
import { cn } from "../../lib/cn";
import { CeoMotivators } from "./motivators/CeoMotivators";

const MODE_ICONS: Record<CeoViewMode, AppSymbolName> = {
  text: "textformat",
  readAloud: "speaker.wave.2",
  voice: "mic",
};

// The pills stay 32 points tall to save room for the card; this brings each touch to 44.
const TAB_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 };

export function CeoModeHeader(props: {
  /** Null until the line first arrives. */
  readonly counts: { readonly toGo: number; readonly working: number } | null;
  /** The latest `fleet` and `line` items from `ceo.subscribe`, null until each first arrives. */
  readonly fleet: CeoFleetStats | null;
  readonly line: CeoLine | null;
  readonly mode: CeoViewMode;
  /** The modes this phone and machine can run; the others show greyed out with `unavailableHint`. */
  readonly readyModes: ReadonlySet<CeoViewMode>;
  readonly unavailableHint: string;
  readonly onModeChange: (mode: CeoViewMode) => void;
  /** The machine's name, shown when CTO mode is on for more than one; tapping moves to the next. */
  readonly environment: { readonly label: string; readonly onNext: () => void } | null;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const [stats, setStats] = useState(false);
  return (
    // Above the card, so the fleet strip's flying card and record pill can draw over its top edge.
    <View className="z-10 gap-1 px-3 pb-1">
      <View className="flex-row items-center gap-2">
        <IconButton
          accessibilityLabel={gt`Leave CTO mode`}
          icon="chevron.down"
          onPress={props.onLeave}
        />
        <AppText
          textRole="headline"
          className="min-w-0 flex-1 font-t3-bold tabular-nums"
          accessibilityRole="header"
          numberOfLines={1}
        >
          {props.counts === null
            ? gt`CTO mode`
            : gt`${{ toGo: props.counts.toGo }} to go · ${{ working: props.counts.working }} working`}
        </AppText>
        <IconButton
          icon="chart.bar.xaxis"
          accessibilityLabel={stats ? gt`Hide activity` : gt`Show activity`}
          onPress={() => setStats(!stats)}
        />
        {props.environment === null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.environment.label}
            accessibilityHint={gt`Shows the next machine with CTO mode on.`}
            onPress={props.environment.onNext}
            hitSlop={TAB_HIT_SLOP}
            className="min-h-8 max-w-40 flex-row items-center gap-1 rounded-full bg-grouped-card px-3 py-1.5 active:opacity-70"
          >
            <AppText
              textRole="caption"
              className="min-w-0 shrink font-t3-semibold text-secondary-foreground"
              numberOfLines={1}
            >
              {props.environment.label}
            </AppText>
            <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <SymbolView
                name="arrow.left.arrow.right"
                size={11}
                tintColorClassName="accent-icon"
              />
            </View>
          </Pressable>
        )}
      </View>
      <CeoModeSwitch
        mode={props.mode}
        readyModes={props.readyModes}
        unavailableHint={props.unavailableHint}
        onModeChange={props.onModeChange}
      />
      {stats ? <CeoMotivators fleet={props.fleet} line={props.line} /> : null}
    </View>
  );
}

function CeoModeSwitch(props: {
  readonly mode: CeoViewMode;
  readonly readyModes: ReadonlySet<CeoViewMode>;
  readonly unavailableHint: string;
  readonly onModeChange: (mode: CeoViewMode) => void;
}) {
  const gt = useGT();
  const labels: Record<CeoViewMode, string> = {
    text: gt({ context: "CTO mode: text and taps" })`Text`,
    readAloud: gt({ context: "CTO mode: cards read aloud" })`Read aloud`,
    voice: gt({ context: "CTO mode: two-way voice" })`Voice`,
  };
  return (
    <View className="flex-row gap-2" accessibilityRole="tablist">
      {CEO_VIEW_MODES.map((mode) => {
        const ready = props.readyModes.has(mode);
        const selected = props.mode === mode;
        return (
          <Pressable
            key={mode}
            accessibilityRole="tab"
            accessibilityLabel={labels[mode]}
            accessibilityHint={ready ? undefined : props.unavailableHint}
            accessibilityState={{ selected, disabled: !ready }}
            disabled={!ready}
            onPress={() => props.onModeChange(mode)}
            hitSlop={TAB_HIT_SLOP}
            className={cn(
              "min-h-8 flex-row items-center gap-1.5 rounded-full px-3 py-1.5 active:opacity-70",
              selected ? "bg-primary" : "bg-grouped-card",
              !ready && "opacity-40",
            )}
          >
            <SymbolView
              name={MODE_ICONS[mode]}
              size={13}
              tintColorClassName={selected ? "accent-primary-foreground" : "accent-icon"}
            />
            <AppText
              textRole="caption"
              className={cn(
                "font-t3-semibold",
                selected ? "text-primary-foreground" : "text-secondary-foreground",
              )}
            >
              {labels[mode]}
            </AppText>
          </Pressable>
        );
      })}
    </View>
  );
}
