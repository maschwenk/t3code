import type { CeoFleetThread, CeoLine } from "@t3tools/contracts/ceoMode";
import {
  CEO_LAUNCH_TTL_MS,
  type CeoLaunch,
  ceoFleetOrder,
  ceoLaunchOutcome,
} from "@t3tools/client-runtime/ceo-motivators";
import { T, useGT, Var } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View, type ViewInstance } from "react-native";
import Reanimated, {
  cancelAnimation,
  Easing,
  FadeIn,
  FadeOut,
  Keyframe,
  LayoutAnimationConfig,
  LinearTransition,
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  ZoomIn,
  ZoomOut,
} from "react-native-reanimated";

import { AppText as Text } from "../../../components/ui/AppText";
import { useAppActive, useReduceMotionEnabled } from "../../../lib/appState";
import { useDeadlinePassed } from "../../../lib/clock";
import type { CeoColors } from "./ceoColors";
import { type CeoFleetLaunch, type CeoFleetLaunchRect, onCeoFleetLaunch } from "./ceoFleetLaunch";

// Past this many the fleet no longer reads as dots; the rest fold into "+N".
const MAX_DOTS = 48;
// A glow sweeps the dots once per beat, then nothing animates until the next one.
const BEAT_MS = 5_000;
const SWEEP_MS = 1_400;
// How many dots the sweeping glow covers at once.
const GLOW_SPAN = 2.4;

interface StripLaunch extends CeoLaunch {
  readonly id: string;
  readonly title: string;
  readonly from: CeoFleetLaunchRect | null;
  readonly flown: boolean;
}

/** A card's flight, in the strip's own coordinates. */
interface Flight {
  readonly launchId: string;
  readonly title: string;
  readonly from: CeoFleetLaunchRect;
  readonly to: CeoFleetLaunchRect;
}

function glowOpacity(beat: number, index: number, count: number): number {
  "worklet";
  const position = beat * (count + GLOW_SPAN) - index;
  if (position <= 0 || position >= GLOW_SPAN) return 0;
  return position < 0.6 ? position / 0.6 : 1 - (position - 0.6) / (GLOW_SPAN - 0.6);
}

const POP_IN = ZoomIn.springify().damping(11);
const IGNITE = new Keyframe({
  0: { opacity: 0, transform: [{ scale: 0.3 }] },
  40: { opacity: 1, transform: [{ scale: 1.9 }], easing: Easing.out(Easing.cubic) },
  100: { opacity: 1, transform: [{ scale: 1 }], easing: Easing.inOut(Easing.cubic) },
}).duration(720);
const LEAVE = ZoomOut.duration(240);
const REFLOW = LinearTransition.duration(220);
const COUNT_IN = FadeIn.duration(180);
// The title stays readable while the card lifts off; the fleet's color fills it as it becomes a dot.
const TITLE_FADE = new Keyframe({
  0: { opacity: 1 },
  30: { opacity: 1 },
  55: { opacity: 0 },
  100: { opacity: 0 },
}).duration(720);
const FILL_IN = new Keyframe({
  0: { opacity: 0 },
  40: { opacity: 0 },
  80: { opacity: 1 },
  100: { opacity: 1 },
}).duration(720);

function FleetDot(props: {
  readonly thread: CeoFleetThread;
  readonly index: number;
  readonly count: number;
  readonly beat: SharedValue<number>;
  readonly launched: boolean;
  readonly reduceMotion: boolean;
  readonly colors: CeoColors;
}) {
  const { beat, index, count } = props;
  const glow = useAnimatedStyle(() => ({ opacity: glowOpacity(beat.get(), index, count) }));
  return (
    <Reanimated.View
      entering={props.reduceMotion ? undefined : props.launched ? IGNITE : POP_IN}
      exiting={props.reduceMotion ? undefined : LEAVE}
      layout={props.reduceMotion ? undefined : REFLOW}
      accessible
      accessibilityLabel={props.thread.title}
      className="size-2.5"
    >
      <Reanimated.View
        pointerEvents="none"
        className="absolute -inset-1 rounded-full"
        style={[{ backgroundColor: props.colors.fleetGlow }, glow]}
      />
      <View className="size-2.5 rounded-full" style={{ backgroundColor: props.colors.fleet }} />
    </Reanimated.View>
  );
}

function IncomingDot(props: {
  readonly launch: StripLaunch;
  readonly colors: CeoColors;
  readonly onMeasured: (launchId: string, rect: CeoFleetLaunchRect) => void;
}) {
  const gt = useGT();
  const ref = useRef<ViewInstance>(null);
  const expired = useDeadlinePassed(props.launch.launchedAtMs + CEO_LAUNCH_TTL_MS);
  if (expired) return null;
  return (
    <View
      ref={ref}
      accessible
      accessibilityLabel={gt`${{ title: props.launch.title }}, starting`}
      onLayout={() =>
        ref.current?.measureInWindow((x, y, width, height) =>
          props.onMeasured(props.launch.id, { x, y, width, height }),
        )
      }
      className="size-2.5 rounded-full border-2"
      style={{ borderColor: props.colors.fleet, opacity: props.launch.flown ? 1 : 0 }}
    />
  );
}

function LaunchGhost(props: {
  readonly flight: Flight;
  readonly colors: CeoColors;
  readonly onLanded: (launchId: string) => void;
}) {
  const { flight, onLanded } = props;
  const { from, to } = flight;
  const dx = to.x + to.width / 2 - (from.x + from.width / 2);
  const dy = to.y + to.height / 2 - (from.y + from.height / 2);
  // Launches with no size are dropped earlier; never scale by infinity if one gets through.
  const scaleX = to.width / Math.max(from.width, 1);
  const scaleY = to.height / Math.max(from.height, 1);
  const flightIn = new Keyframe({
    0: {
      opacity: 1,
      transform: [{ translateX: 0 }, { translateY: 0 }, { scaleX: 1 }, { scaleY: 1 }],
    },
    22: {
      opacity: 1,
      transform: [
        { translateX: dx * 0.08 },
        { translateY: dy * 0.08 - 16 },
        { scaleX: 0.94 },
        { scaleY: 0.94 },
      ],
      easing: Easing.out(Easing.quad),
    },
    88: {
      opacity: 1,
      transform: [
        { translateX: dx * 0.98 },
        { translateY: dy * 0.98 },
        { scaleX: scaleX * 1.3 },
        { scaleY: scaleY * 1.3 },
      ],
      easing: Easing.bezier(0.55, 0, 0.2, 1),
    },
    100: {
      opacity: 0,
      transform: [{ translateX: dx }, { translateY: dy }, { scaleX }, { scaleY }],
    },
  })
    .duration(720)
    .withCallback(() => {
      "worklet";
      runOnJS(onLanded)(flight.launchId);
    });
  // Its resting opacity is 0, so nothing shows between the flight's end and its unmount.
  return (
    <Reanimated.View
      pointerEvents="none"
      entering={flightIn}
      className="absolute items-center justify-center overflow-hidden rounded-2xl border bg-card px-4"
      style={{
        left: from.x,
        top: from.y,
        width: from.width,
        height: from.height,
        opacity: 0,
        borderColor: props.colors.fleet,
        zIndex: 20,
        elevation: 20,
      }}
    >
      <Reanimated.View
        entering={FILL_IN}
        className="absolute inset-0"
        style={{ backgroundColor: props.colors.fleet, opacity: 0 }}
      />
      <Reanimated.Text
        entering={TITLE_FADE}
        numberOfLines={1}
        className="font-sans text-sm font-t3-medium text-foreground"
        style={{ opacity: 0 }}
      >
        {flight.title}
      </Reanimated.Text>
    </Reanimated.View>
  );
}

/**
 * A big count, one dot per working thread, then a faint dot for each thread short of the record
 * for most working at once. Cards sent with `launchCardIntoFleet` fly in and wait as hollow dots
 * until their threads start. The flight draws inside this view, so the CEO mode screen keeps its
 * header above the card (a higher `zIndex`) and lets no parent clip it, for the card to rise over.
 */
export function CeoFleetStrip(props: {
  readonly working: ReadonlyArray<CeoFleetThread>;
  readonly line: CeoLine | null;
  /** Most threads ever working at once, today included. */
  readonly peakHigh: number;
  /** The count just set a new record. */
  readonly newHigh: boolean;
  readonly colors: CeoColors;
}) {
  const gt = useGT();
  const reduceMotion = useReduceMotionEnabled();
  const appActive = useAppActive();
  const root = useRef<ViewInstance>(null);
  const [launches, setLaunches] = useState<ReadonlyArray<StripLaunch>>([]);
  const [flights, setFlights] = useState<ReadonlyArray<Flight>>([]);
  const beat = useSharedValue(0);
  const ordered = ceoFleetOrder(props.working);
  const workingIds = new Set(ordered.map((thread) => thread.threadId));
  const notes = props.line?.notes ?? [];
  const outcomes = launches.map((launch) => ceoLaunchOutcome(launch, workingIds, notes));
  const waiting = launches.filter((_, index) => outcomes[index] === "waiting");
  const landedIds = new Set(
    launches.filter((_, index) => outcomes[index] === "landed").map((launch) => launch.threadId),
  );
  const shown = ordered.slice(0, MAX_DOTS);
  const ghosts = Math.max(
    0,
    Math.min(MAX_DOTS - shown.length, props.peakHigh - ordered.length) - waiting.length,
  );
  // A locked or backgrounded phone shows nothing, so the beat stops rather than wake JS.
  const quiet = shown.length === 0 || reduceMotion || !appActive;

  const onLaunch = useEffectEvent((launch: CeoFleetLaunch) => {
    setLaunches((current) => [
      ...current.filter(
        (entry) =>
          entry.threadId !== launch.threadId &&
          ceoLaunchOutcome(entry, workingIds, notes) === "waiting" &&
          launch.launchedAtMs - entry.launchedAtMs <= CEO_LAUNCH_TTL_MS,
      ),
      {
        ...launch,
        id: `${launch.threadId}:${launch.launchedAtMs}`,
        knownNoteIds: new Set(notes.map((note) => note.id)),
        flown: false,
      },
    ]);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens, while mounted, for cards the card views send up into the strip
  useEffect(() => onCeoFleetLaunch((launch) => onLaunch(launch)), []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times the heartbeat sweep on the UI thread while mounted; nothing animates between beats
  useEffect(() => {
    if (quiet) return;
    const sweep = () => {
      beat.set(0);
      beat.set(withTiming(1, { duration: SWEEP_MS, easing: Easing.linear }));
    };
    sweep();
    const timer = setInterval(sweep, BEAT_MS);
    return () => {
      clearInterval(timer);
      cancelAnimation(beat);
      beat.set(0);
    };
  }, [beat, quiet]);

  const markFlown = (launchId: string) => {
    setFlights((current) => current.filter((flight) => flight.launchId !== launchId));
    setLaunches((current) =>
      current.map((launch) => (launch.id === launchId ? { ...launch, flown: true } : launch)),
    );
  };
  const onSlotMeasured = (launchId: string, slot: CeoFleetLaunchRect) => {
    const launch = launches.find((entry) => entry.id === launchId);
    if (launch === undefined || launch.flown) return;
    const strip = root.current;
    if (reduceMotion || strip === null) {
      markFlown(launchId);
      return;
    }
    strip.measureInWindow((rootX, rootY) => {
      const to = { ...slot, x: slot.x - rootX, y: slot.y - rootY };
      const from =
        launch.from === null
          ? { x: to.x - 100, y: to.y + 260, width: 200, height: 44 }
          : { ...launch.from, x: launch.from.x - rootX, y: launch.from.y - rootY };
      setFlights((current) =>
        current.some((flight) => flight.launchId === launchId)
          ? current
          : [...current, { launchId, title: launch.title, from, to }],
      );
    });
  };

  return (
    <View
      ref={root}
      className="flex-row items-center gap-3 overflow-visible"
      style={{ zIndex: 10, elevation: 10 }}
    >
      <View className="flex-row items-baseline gap-1.5">
        <Reanimated.Text
          key={ordered.length}
          entering={reduceMotion ? undefined : COUNT_IN}
          className="font-sans text-3xl font-t3-bold text-foreground"
          style={props.newHigh ? { color: props.colors.fleet } : undefined}
        >
          {ordered.length}
        </Reanimated.Text>
        <Text className="text-sm text-foreground-muted">
          {gt({ context: "threads working right now, after a count" })`working`}
        </Text>
      </View>
      <View
        accessible
        accessibilityLabel={gt`Working threads`}
        className="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5"
      >
        <LayoutAnimationConfig skipEntering>
          {shown.map((thread, index) => (
            <FleetDot
              key={thread.threadId}
              thread={thread}
              index={index}
              count={shown.length}
              beat={beat}
              launched={landedIds.has(thread.threadId)}
              reduceMotion={reduceMotion}
              colors={props.colors}
            />
          ))}
        </LayoutAnimationConfig>
        {waiting.map((launch) => (
          <IncomingDot
            key={launch.id}
            launch={launch}
            colors={props.colors}
            onMeasured={onSlotMeasured}
          />
        ))}
        {Array.from({ length: ghosts }, (_, index) => (
          <View
            key={index}
            className="size-2.5 rounded-full border border-dashed border-foreground-muted opacity-45"
          />
        ))}
        {ordered.length > shown.length ? (
          <Text className="text-xs text-foreground-muted">+{ordered.length - shown.length}</Text>
        ) : null}
      </View>
      {props.peakHigh > ordered.length ? (
        <Reanimated.View
          entering={reduceMotion ? undefined : FadeIn}
          exiting={reduceMotion ? undefined : FadeOut}
        >
          <Text className="text-xs text-foreground-muted">
            <T>
              record <Var>{props.peakHigh}</Var>
            </T>
          </Text>
        </Reanimated.View>
      ) : null}
      {/* An undo or an early start ends the flight: the ring goes, or the dot lights at once. */}
      {flights
        .filter((flight) => waiting.some((launch) => launch.id === flight.launchId))
        .map((flight) => (
          <LaunchGhost
            key={flight.launchId}
            flight={flight}
            colors={props.colors}
            onLanded={markFlown}
          />
        ))}
    </View>
  );
}
