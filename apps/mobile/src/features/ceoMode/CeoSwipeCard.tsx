import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { StyleSheet, View } from "react-native";
import { GestureDetector, ScrollView, usePanGesture } from "react-native-gesture-handler";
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
  ceoSwipeBlocked,
  ceoSwipeDirection,
  ceoSwipeHintProgress,
  type CeoSwipeDirection,
} from "./ceoCardLogic";

const OUT_TIMING = { duration: 190, reduceMotion: ReduceMotion.System };
const BACK_SPRING = { damping: 18, stiffness: 240, reduceMotion: ReduceMotion.System };
// How far a card tilts at a full-width sideways drag, in degrees.
const TILT_DEGREES = 7;
// How far a finger moves before the drag picks an axis, in points.
const DRAG_SLOP: [number, number] = [-12, 12];
// An offset no finger reaches, for an axis that neither starts nor stops the drag.
const NEVER: [number, number] = [-100_000, 100_000];

/**
 * The card on top of the line. Dragging it right settles, left skips, up snoozes and down leaves
 * the card view; a hint names the action as the drag nears the point where it commits. A drag
 * toward an action the thread can't take now springs back. A card taller than its slot scrolls,
 * and then only sideways drags move it; snooze and leave stay on their buttons.
 */
export function CeoSwipeCard(props: {
  readonly children: ReactNode;
  readonly settleLabel: string;
  readonly canSettle: boolean;
  readonly canSnooze: boolean;
  /** False on a device that may only watch this machine. */
  readonly canSkip: boolean;
  /** Runs as a drag commits, before the card flies out, so nothing else acts on it meanwhile. */
  readonly onRelease: (direction: CeoSwipeDirection) => void;
  /** Runs once the card has left the screen, so the next card takes its place. */
  readonly onSwipe: (direction: CeoSwipeDirection) => void;
}) {
  const gt = useGT();
  const { onRelease, onSwipe, canSettle, canSnooze, canSkip } = props;
  const [viewportHeight, setViewportHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const scrolls = viewportHeight > 0 && contentHeight > viewportHeight + 1;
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
  // The worklets compiler takes only plain properties here, so no conditional spread.
  const gesture = usePanGesture({
    activeOffsetX: DRAG_SLOP,
    // A vertical drag on a card that scrolls belongs to the scroll.
    activeOffsetY: scrolls ? NEVER : DRAG_SLOP,
    failOffsetY: scrolls ? DRAG_SLOP : NEVER,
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
      const blocked =
        direction !== null &&
        ceoSwipeBlocked(direction, { settle: canSettle, snooze: canSnooze, skip: canSkip });
      if (direction === null || blocked) {
        if (blocked) runOnJS(blockedFeedback)();
        x.set(withSpring(0, BACK_SPRING));
        y.set(withSpring(0, BACK_SPRING));
        return;
      }
      runOnJS(onRelease)(direction);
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
        <ScrollView
          scrollEnabled={scrolls}
          showsVerticalScrollIndicator={scrolls}
          onLayout={(event) => setViewportHeight(event.nativeEvent.layout.height)}
          onContentSizeChange={(_width, nextHeight) => setContentHeight(nextHeight)}
        >
          {props.children}
        </ScrollView>
        {canSettle ? (
          <SwipeHint
            style={settleHint}
            icon="checkmark.circle"
            label={props.settleLabel}
            at="left"
          />
        ) : null}
        {canSkip ? (
          <SwipeHint style={skipHint} icon="arrow.uturn.forward" label={gt`Skip`} at="right" />
        ) : null}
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
