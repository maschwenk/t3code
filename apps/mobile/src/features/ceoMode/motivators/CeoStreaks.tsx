import type { CeoRecord } from "@t3tools/contracts/ceoMode";
import {
  CEO_COMBO_GAP_MS,
  type CeoCombo,
  type CeoDayView,
  type CeoRecordKind,
  ceoRecordText,
} from "@t3tools/client-runtime/ceo-motivators";
import { secondTick } from "@t3tools/client-runtime/clock";
import { T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { View } from "react-native";
import Reanimated, { Easing, FadeIn, FadeOut, Keyframe } from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import type { CeoColors } from "./ceoColors";

const RING = 2 * Math.PI * 9;
const BUMP = new Keyframe({
  0: { transform: [{ scale: 1.45 }] },
  100: { transform: [{ scale: 1 }], easing: Easing.out(Easing.cubic) },
}).duration(280);

/** Answers in a row, with a ring that runs out a minute after the last one. Shown from two up. */
export function CeoComboCounter(props: {
  readonly combo: CeoCombo;
  readonly colors: CeoColors;
  readonly reduceMotion: boolean;
}) {
  const gt = useGT();
  // A second's step is too small to see on the ring, so it redraws once a second.
  const nowMs = useSyncExternalStore(
    secondTick.subscribe,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const { combo, colors } = props;
  const left =
    combo.breaksAtMs === null
      ? 1
      : Math.min(1, Math.max(0, (combo.breaksAtMs - nowMs) / CEO_COMBO_GAP_MS));
  const tint = combo.count >= 10 ? colors.fire : combo.count >= 5 ? colors.record : colors.fleet;
  return (
    <View
      accessible
      accessibilityLabel={gt`${{ count: combo.count }} answers in a row`}
      className="h-8 flex-row items-center gap-1 rounded-full border pr-3 pl-1"
      style={{ borderColor: tint }}
    >
      <Svg width={24} height={24} viewBox="0 0 24 24">
        <Circle
          cx={12}
          cy={12}
          r={9}
          fill="none"
          stroke={tint}
          strokeOpacity={0.2}
          strokeWidth={3}
        />
        <Circle
          cx={12}
          cy={12}
          r={9}
          fill="none"
          stroke={tint}
          strokeWidth={3}
          strokeLinecap="round"
          strokeDasharray={RING}
          strokeDashoffset={RING * (1 - left)}
          rotation={-90}
          origin="12, 12"
        />
      </Svg>
      {combo.count >= 10 ? <SymbolView name="flame.fill" size={12} tintColor={tint} /> : null}
      <Reanimated.Text
        key={combo.count}
        entering={props.reduceMotion ? undefined : BUMP}
        className="font-sans text-sm font-t3-bold"
        style={{ color: tint }}
      >
        ×{combo.count}
      </Reanimated.Text>
    </View>
  );
}

export interface CeoCelebration {
  readonly id: number;
  readonly record: CeoRecordKind;
  readonly value: number;
  readonly untilMs: number;
}

const SPARKS = Array.from({ length: 14 }, (_, index) => {
  const angle = (index / 14) * 2 * Math.PI + (index % 2) * 0.2;
  const reach = 46 + (index % 3) * 14;
  const flight = new Keyframe({
    0: { opacity: 1, transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }] },
    100: {
      opacity: 0,
      transform: [
        { translateX: Math.cos(angle) * reach },
        { translateY: Math.sin(angle) * reach + 18 },
        { scale: 0.4 },
      ],
      easing: Easing.out(Easing.quad),
    },
  }).duration(760 + (index % 4) * 90);
  return { id: `spark-${index}`, flight, colorIndex: index % 4 };
});

export function CeoCelebrationPill(props: {
  readonly celebration: CeoCelebration;
  readonly colors: CeoColors;
  readonly reduceMotion: boolean;
}) {
  const m = useMessages();
  const { colors } = props;
  const sparkColors = [colors.fleet, colors.record, colors.room, colors.fire];
  return (
    <Reanimated.View
      entering={props.reduceMotion ? undefined : FadeIn.springify()}
      exiting={props.reduceMotion ? undefined : FadeOut}
      accessibilityLiveRegion="polite"
      className="flex-row items-center gap-2 rounded-full border bg-card px-3 py-1.5"
      style={{
        borderColor: colors.record,
        shadowColor: colors.record,
        shadowOpacity: 0.35,
        shadowRadius: 10,
        shadowOffset: { width: 0, height: 2 },
      }}
    >
      {props.reduceMotion
        ? null
        : SPARKS.map((spark) => (
            <Reanimated.View
              key={spark.id}
              entering={spark.flight}
              pointerEvents="none"
              className="absolute size-1.5 rounded-full"
              style={{
                left: "50%",
                top: "50%",
                opacity: 0,
                backgroundColor: sparkColors[spark.colorIndex],
              }}
            />
          ))}
      <SymbolView name="trophy" size={14} tintColor={colors.record} />
      <Text className="text-sm font-t3-medium text-foreground">
        {ceoRecordText(props.celebration, m)}
      </Text>
    </Reanimated.View>
  );
}

function RecordRow(props: {
  readonly label: string;
  readonly today: number;
  readonly todayDay: string;
  readonly best: CeoRecord | null;
  readonly format: (value: number) => string;
  readonly colors: CeoColors;
}) {
  const locale = useLocale();
  const { best } = props;
  const isToday = best !== null && best.value <= props.today;
  return (
    <View className="flex-row items-baseline gap-3">
      <Text className="flex-1 text-sm text-foreground-muted">{props.label}</Text>
      <Text
        className="w-14 text-right text-sm font-t3-medium text-foreground"
        style={isToday ? { color: props.colors.record } : undefined}
      >
        {props.format(props.today)}
      </Text>
      <Text className="w-28 text-right text-sm text-foreground">
        {best === null ? (
          "–"
        ) : best.day === props.todayDay ? (
          <T>
            <Var>{props.format(best.value)}</Var> today
          </T>
        ) : (
          <T>
            <Var>{props.format(best.value)}</Var> on{" "}
            <Var>
              {new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(
                Date.parse(`${best.day}T12:00:00`),
              )}
            </Var>
          </T>
        )}
      </Text>
    </View>
  );
}

/** Today's numbers against the best day so far. */
export function CeoRecordsPanel(props: {
  readonly day: CeoDayView;
  readonly colors: CeoColors;
  readonly reduceMotion: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const hours = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const { today, records } = props.day;
  return (
    <Reanimated.View
      entering={props.reduceMotion ? undefined : FadeIn.duration(160)}
      className="gap-1 rounded-2xl bg-grouped-card p-3"
    >
      <View className="flex-row gap-3">
        <View className="flex-1" />
        <Text className="w-14 text-right text-xs text-foreground-muted">
          <T>Today</T>
        </Text>
        <Text className="w-28 text-right text-xs text-foreground-muted">
          <T>Best day</T>
        </Text>
      </View>
      <RecordRow
        label={gt`Most working at once`}
        today={today.peakWorking}
        todayDay={today.day}
        best={records.peakWorking}
        format={String}
        colors={props.colors}
      />
      <RecordRow
        label={gt`Working hours`}
        today={today.workingHours}
        todayDay={today.day}
        best={records.workingHours}
        format={(value) => hours.format(value)}
        colors={props.colors}
      />
      <RecordRow
        label={gt`Best combo`}
        today={today.bestStreak}
        todayDay={today.day}
        best={records.bestStreak}
        format={(value) => `×${value}`}
        colors={props.colors}
      />
      <Text className="pt-1 text-xs text-foreground-muted">
        <T>
          <Var>{today.cardsAnswered}</Var> cards answered today
        </T>
      </Text>
    </Reanimated.View>
  );
}
