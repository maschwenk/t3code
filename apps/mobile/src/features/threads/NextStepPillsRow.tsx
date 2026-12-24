import type { NextStepPill } from "@t3tools/contracts/nextSteps";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import type { NextStepRow } from "./nextStepPills.logic";

function Pill(props: {
  readonly label: string;
  readonly accessibilityHint?: string;
  readonly muted?: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
  readonly onLongPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      {...(props.accessibilityHint ? { accessibilityHint: props.accessibilityHint } : {})}
      disabled={props.disabled}
      onPress={props.onPress}
      {...(props.onLongPress ? { onLongPress: props.onLongPress, delayLongPress: 350 } : {})}
      hitSlop={4}
      className={props.disabled ? "opacity-45" : "active:opacity-70"}
    >
      <View
        className={cn(
          "min-h-8 flex-row items-center rounded-2xl border px-3 py-1.5",
          props.muted ? "border-border-subtle bg-grouped-card" : "border-border bg-subtle",
        )}
      >
        <Text
          textRole="footnote"
          numberOfLines={1}
          className={cn(
            "max-w-[240px] font-t3-medium",
            props.muted ? "text-foreground-muted" : "text-foreground",
          )}
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * The model's likely next messages, then Settle and Snooze. Tap sends a pill's message;
 * long-press puts it in the box to edit and shows what it will do.
 */
export function NextStepPillsRow(props: {
  readonly row: NextStepRow;
  readonly disabled: boolean;
  readonly onSend: (pill: NextStepPill) => void;
  readonly onEdit: (pill: NextStepPill) => void;
  readonly onSettle: () => void;
  readonly onSnooze: () => void;
}) {
  const gt = useGT();
  const { row } = props;
  return (
    <View className="gap-1 pb-2">
      {row.detail ? (
        <Text textRole="caption" numberOfLines={1} className="px-4 text-foreground-muted">
          {row.detail}
        </Text>
      ) : null}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="always"
        contentContainerClassName="gap-2 px-3"
      >
        {row.pills.map((pill) => (
          <Pill
            key={pill.label}
            label={pill.label}
            {...(pill.detail ? { accessibilityHint: pill.detail } : {})}
            disabled={props.disabled}
            onPress={() => props.onSend(pill)}
            onLongPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              props.onEdit(pill);
            }}
          />
        ))}
        {row.showSettle ? (
          <Pill
            label={gt({ context: "verb, thread action" })`Settle`}
            muted
            disabled={props.disabled}
            onPress={props.onSettle}
          />
        ) : null}
        {row.showSnooze ? (
          <Pill
            label={gt`Snooze until tomorrow`}
            muted
            disabled={props.disabled}
            onPress={props.onSnooze}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}
