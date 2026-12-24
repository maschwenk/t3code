import type { CeoFleetStats } from "@t3tools/contracts/ceoMode";
import {
  type CeoPlanGauge,
  ceoPlanGaugeText,
  ceoPlanGauges,
} from "@t3tools/client-runtime/ceo-motivators";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { useDeadlinePassed } from "../../../lib/clock";
import { PROVIDER_LABEL, usageProviderKind, useProviderColors } from "../../usage/usageProviders";
import type { CeoColors } from "./ceoColors";

function PlanGauge(props: { readonly gauge: CeoPlanGauge; readonly colors: CeoColors }) {
  const gt = useGT();
  const m = useMessages();
  const providerColors = useProviderColors();
  const { gauge, colors } = props;
  const { plan } = gauge;
  const kind = usageProviderKind(plan.driver);
  const name = kind === null ? plan.driver : PROVIDER_LABEL[kind];
  const color = kind === null ? colors.fleet : providerColors[kind];
  const pace = ceoPlanGaugeText(gauge, m);
  return (
    <View
      accessible
      accessibilityLabel={gt`${{ name }} ${{ window: plan.label }}: ${{ pace }}`}
      className="flex-row items-center gap-2 rounded-lg border px-2 py-1"
      style={{
        borderColor: gauge.glow ? colors.room : "transparent",
        backgroundColor: gauge.glow ? colors.roomGlow : undefined,
        shadowColor: colors.room,
        shadowOpacity: gauge.glow ? 0.5 : 0,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 0 },
      }}
    >
      <Text className="text-xs font-t3-medium text-foreground">{name}</Text>
      <View className="h-1.5 w-16 overflow-hidden rounded-full bg-subtle-strong">
        <View
          className="absolute inset-y-0 left-0 rounded-full"
          style={{ width: `${gauge.used}%`, backgroundColor: color }}
        />
        {gauge.projected !== null && gauge.projected > gauge.used ? (
          <View
            className="absolute inset-y-0 rounded-r-full"
            style={{
              left: `${gauge.used}%`,
              width: `${gauge.projected - gauge.used}%`,
              backgroundColor: color,
              opacity: 0.35,
            }}
          />
        ) : null}
        {gauge.glow && gauge.projected !== null ? (
          <View
            className="absolute inset-y-0 right-0 border-l"
            style={{
              left: `${gauge.projected}%`,
              borderColor: colors.room,
              backgroundColor: colors.roomGlow,
            }}
          />
        ) : null}
      </View>
      <Text
        className="text-xs text-foreground-muted"
        style={gauge.glow ? { color: colors.room } : undefined}
      >
        {plan.projectedPercent === null
          ? `${gauge.used}%`
          : `${gauge.used}% → ${plan.projectedPercent}%`}
      </Text>
    </View>
  );
}

/**
 * Tokens per minute across every thread, then one gauge per plan: how much of its window is used,
 * where use lands at the reset at this pace (the lighter part), and a green glow when allowance
 * would be left over, which is room for more threads.
 */
export function CeoBurnGauge(props: { readonly fleet: CeoFleetStats; readonly colors: CeoColors }) {
  const locale = useLocale();
  const { fleet, colors } = props;
  const warmedUp = useDeadlinePassed(
    Date.parse(fleet.tokensCountedSince) + fleet.tokenWindowMinutes * 60_000,
  );
  const rate = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: fleet.tokensPerMinute >= 1_000_000 ? 1 : 0,
  }).format(fleet.tokensPerMinute);
  return (
    <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1.5">
      <View className="flex-row items-center gap-1">
        <SymbolView
          name="flame.fill"
          size={14}
          tintColor={fleet.tokensPerMinute > 0 ? colors.fire : undefined}
          tintColorClassName={fleet.tokensPerMinute > 0 ? undefined : "accent-icon-subtle"}
        />
        <Text className="text-sm font-t3-bold text-foreground">{rate}</Text>
        <Text className="text-sm text-foreground-muted">
          <T>tokens/min</T>
        </Text>
        {warmedUp ? null : (
          <Text className="text-xs text-foreground-muted">
            <T>warming up</T>
          </Text>
        )}
      </View>
      {ceoPlanGauges(fleet.plans).map((gauge) => (
        <PlanGauge key={gauge.plan.id} gauge={gauge} colors={colors} />
      ))}
    </View>
  );
}
