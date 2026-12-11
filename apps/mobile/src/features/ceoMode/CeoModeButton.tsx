import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { CeoSummaryText } from "./CeoSummaryText";
import { ceoModeEnvironment, useCeoModeEnvironments, useCeoViewResubscribes } from "./ceoModeState";
import { useCeoWrapUp } from "./ceoWrapUp";

/**
 * The way into CEO mode, at the top of the Threads list: how many cards wait on the first machine
 * that has CEO mode on. It shows only where the machine offers CEO mode and its Labs switch is on.
 */
export function CeoModeButton(props: {
  /** Off while another screen covers the list, so the count stops streaming. */
  readonly live: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const environments = useCeoModeEnvironments();
  const target = environments[0] ?? null;
  const view = useEnvironmentQuery(
    props.live && target !== null
      ? ceoModeEnvironment.view({ environmentId: target.environmentId, input: {} })
      : null,
  );
  useCeoViewResubscribes(view, props.live && target !== null);
  const wrapUp = useCeoWrapUp();
  if (target === null) return null;
  const line = view.data?.line ?? null;
  const toGo = line?.toGo ?? null;
  const detail =
    wrapUp !== null ? (
      <CeoSummaryText summary={wrapUp.summary} working={wrapUp.working} />
    ) : line === null ? (
      gt`Answer stalled threads one card at a time`
    ) : line.toGo === 0 ? (
      line.working === 0 ? (
        gt`Nothing waiting`
      ) : (
        gt`All ${{ count: String(line.working) }} working`
      )
    ) : (
      gt`${{ toGo: String(line.toGo) }} to go · ${{ working: String(line.working) }} working`
    );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={gt`Opens CEO mode's cards`}
      onPress={() =>
        navigation.navigate("CeoMode", { environmentId: String(target.environmentId) })
      }
      className="mx-4 mb-3 flex-row items-center gap-3 rounded-2xl border border-border-subtle bg-card px-4 py-3 active:opacity-70"
    >
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="size-10 items-center justify-center rounded-xl bg-grouped-card"
      >
        <SymbolView name="square.on.square" size={20} tintColorClassName="accent-icon" />
      </View>
      <View className="min-w-0 flex-1">
        <AppText textRole="body" className="font-t3-semibold">
          {gt`CEO mode`}
        </AppText>
        <AppText textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
          {detail}
        </AppText>
      </View>
      {toGo === null || toGo === 0 ? null : (
        <View className="min-w-8 items-center rounded-full bg-primary px-2.5 py-1">
          <AppText
            textRole="footnote"
            className="font-t3-bold text-primary-foreground tabular-nums"
            accessibilityLabel={gt`${plural(
              { count: toGo },
              {
                one: part`${{ count: toGo }} card waiting`,
                other: part`${{ count: toGo }} cards waiting`,
              },
            )}`}
          >
            {String(toGo)}
          </AppText>
        </View>
      )}
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <SymbolView name="chevron.right" size={14} tintColorClassName="accent-chevron" />
      </View>
    </Pressable>
  );
}
