import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";

import { AppText } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import {
  CEO_SWIPE_SIDEWAYS_SHARE,
  CEO_SWIPE_VERTICAL_SHARE,
  ceoSwipeDirection,
  ceoSwipeHintProgress,
  type CeoSwipeDirection,
} from "./ceoCardLogic";

const OUT_TIMING = { duration: 190, reduceMotion: ReduceMotion.System };
const BACK_SPRING = { damping: 18, stiffness: 240, reduceMotion: ReduceMotion.System };
// How far a card tilts at a full-width sideways drag, in degrees.
const TILT_DEGREES = 7;

/**
 * The card on top of the line. Dragging it right settles, left skips, up snoozes and down leaves
 * the card view; a hint names the action as the drag nears the point where it commits. A drag
 * toward an action the thread can't take now springs back.
 */
export function CeoSwipeCard(props: {
  readonly children: ReactNode;
  readonly settleLabel: string;
  readonly canSettle: boolean;
  readonly canSnooze: boolean;
  /** Runs once the card has left the screen, so the next card takes its place. */
  readonly onSwipe: (direction: CeoSwipeDirection) => void;
}) {
  const gt = useGT();
  const { onSwipe, canSettle, canSnooze } = props;
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const width = useSharedValue(0);
  const height = useSharedValue(0);
  const commitFeedback = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  };
  const blockedFeedback = () => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
  };
  const gesture = usePanGesture({
    activeOffsetX: [-12, 12],
    activeOffsetY: [-12, 12],
    onUpdate: (event) => {
      x.set(event.translationX);
      y.set(event.translationY);
    },
    onDeactivate: (event) => {
      const direction = event.canceled
        ? null
        : ceoSwipeDirection(
            {
              translationX: event.translationX,
              translationY: event.translationY,
              velocityX: event.velocityX,
              velocityY: event.velocityY,
            },
            { width: width.value, height: height.value },
          );
      const blocked = (direction === "right" && !canSettle) || (direction === "up" && !canSnooze);
      if (direction === null || blocked) {
        if (blocked) runOnJS(blockedFeedback)();
        x.set(withSpring(0, BACK_SPRING));
        y.set(withSpring(0, BACK_SPRING));
        return;
      }
      runOnJS(commitFeedback)();
      const far = Math.max(width.value, height.value, 400) * 1.3;
      x.set(
        withTiming(
          direction === "right" ? far : direction === "left" ? -far : event.translationX,
          OUT_TIMING,
        ),
      );
      y.set(
        withTiming(
          direction === "down" ? far : direction === "up" ? -far : event.translationY,
          OUT_TIMING,
          (finished) => {
            if (finished) runOnJS(onSwipe)(direction);
          },
        ),
      );
    },
  });
  const cardStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: x.value },
      { translateY: y.value },
      { rotate: `${width.value > 0 ? (x.value / width.value) * TILT_DEGREES : 0}deg` },
    ],
  }));
  const settleHint = useAnimatedStyle(() => ({
    opacity: ceoSwipeHintProgress(x.value, y.value, width.value * CEO_SWIPE_SIDEWAYS_SHARE),
  }));
  const skipHint = useAnimatedStyle(() => ({
    opacity: ceoSwipeHintProgress(-x.value, y.value, width.value * CEO_SWIPE_SIDEWAYS_SHARE),
  }));
  const snoozeHint = useAnimatedStyle(() => ({
    opacity: ceoSwipeHintProgress(-y.value, x.value, height.value * CEO_SWIPE_VERTICAL_SHARE),
  }));
  const leaveHint = useAnimatedStyle(() => ({
    opacity: ceoSwipeHintProgress(y.value, x.value, height.value * CEO_SWIPE_VERTICAL_SHARE),
  }));
  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        collapsable={false}
        className="flex-1 overflow-hidden rounded-[28px] border border-border-subtle bg-card"
        style={cardStyle}
        onLayout={(event) => {
          width.set(event.nativeEvent.layout.width);
          height.set(event.nativeEvent.layout.height);
        }}
      >
        {props.children}
        {canSettle ? (
          <SwipeHint
            style={settleHint}
            icon="checkmark.circle"
            label={props.settleLabel}
            at="left"
          />
        ) : null}
        <SwipeHint style={skipHint} icon="arrow.uturn.forward" label={gt`Skip`} at="right" />
        {canSnooze ? (
          <SwipeHint style={snoozeHint} icon="moon" label={gt`Snooze to 8 AM`} at="bottom" />
        ) : null}
        <SwipeHint style={leaveHint} icon="chevron.down" label={gt`Leave`} at="top" />
      </Animated.View>
    </GestureDetector>
  );
}

function SwipeHint(props: {
  readonly style: ReturnType<typeof useAnimatedStyle>;
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly at: "left" | "right" | "top" | "bottom";
}) {
  return (
    <Animated.View
      pointerEvents="none"
      // The fixed actions below the card say the same to screen readers.
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, props.style]}
      className={cn(
        "bg-screen/80 p-6",
        props.at === "left" && "items-start justify-center",
        props.at === "right" && "items-end justify-center",
        props.at === "top" && "items-center justify-start",
        props.at === "bottom" && "items-center justify-end",
      )}
    >
      <View className="items-center gap-2 rounded-3xl bg-grouped-card px-5 py-4">
        <SymbolView name={props.icon} size={30} tintColorClassName="accent-secondary-foreground" />
        <AppText textRole="headline" className="font-t3-bold text-secondary-foreground">
          {props.label}
        </AppText>
      </View>
    </Animated.View>
  );
}
