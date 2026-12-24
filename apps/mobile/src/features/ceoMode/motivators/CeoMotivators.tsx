import { useAtomValue } from "@effect/atom-react";
import type { CeoFleetStats, CeoLine } from "@t3tools/contracts/ceoMode";
import {
  type CeoMotivatorMemory,
  ceoCombo,
  ceoLiveDay,
  stepCeoMotivators,
} from "@t3tools/client-runtime/ceo-motivators";
import type { CeoCue } from "@t3tools/client-runtime/ceo-motivator-sounds";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { useReduceMotionEnabled } from "../../../lib/appState";
import { useDeadlinePassed } from "../../../lib/clock";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";
import { CeoBurnGauge } from "./CeoBurnGauge";
import { useCeoColors } from "./ceoColors";
import { CeoFleetStrip } from "./CeoFleetStrip";
import { playCeoFeedback } from "./ceoMotivatorFeedback";
import {
  type CeoCelebration,
  CeoCelebrationPill,
  CeoComboCounter,
  CeoRecordsPanel,
} from "./CeoStreaks";

const CELEBRATION_MS = 4_500;

export interface CeoMotivatorsProps {
  /** The latest `fleet` item from `ceo.subscribe`; null until the first one arrives. */
  readonly fleet: CeoFleetStats | null;
  /** The latest `line` item. With it the combo counts an answer the moment it is made. */
  readonly line: CeoLine | null;
}

/**
 * CTO mode's header: the fleet strip, the burn gauge, the combo, today's records and a mute
 * button. Mount it once in the CTO mode screen, above the card in z-order so an answered card
 * can fly up over it; it plays its own sounds, haptics and celebrations.
 */
export function CeoMotivators({ fleet, line }: CeoMotivatorsProps) {
  const gt = useGT();
  const colors = useCeoColors();
  const reduceMotion = useReduceMotionEnabled();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Until the saved choice loads, a phone muted earlier must not make a sound.
  const preferencesLoaded = AsyncResult.isSuccess(preferences);
  const muted = preferencesLoaded ? preferences.value.ceoSoundsMuted === true : true;
  const combo = ceoCombo(line, fleet);
  const comboOver = useDeadlinePassed(combo.breaksAtMs);
  const liveCombo = comboOver ? 0 : combo.count;
  // Records and celebrations wait for the undo window: an answer taken back must leave no trace.
  const committedCombo = comboOver ? 0 : combo.committed;
  const memory = useRef<CeoMotivatorMemory | null>(null);
  const [seenPeak, setSeenPeak] = useState(0);
  const [seenCombo, setSeenCombo] = useState(0);
  const [celebration, setCelebration] = useState<CeoCelebration | null>(null);
  const celebrationOver = useDeadlinePassed(celebration?.untilMs ?? null);
  const [recordsOpen, setRecordsOpen] = useState(false);

  const play = useEffectEvent((cue: CeoCue) => playCeoFeedback(cue, muted));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays each fleet update's sound and haptic once, starts the record celebration that goes with them and keeps today's numbers as seen here
  useEffect(() => {
    if (fleet === null) return;
    const step = stepCeoMotivators(memory.current, fleet, committedCombo);
    memory.current = step.memory;
    setSeenPeak(step.memory.seenToday.peakWorking);
    setSeenCombo(step.memory.seenToday.bestStreak);
    const record = step.events.find((event) => event.kind === "record");
    if (record?.kind === "record") {
      const nowMs = Date.now();
      setCelebration({
        id: nowMs,
        record: record.record,
        value: record.value,
        untilMs: nowMs + CELEBRATION_MS,
      });
      play("newHigh");
    } else if (step.events.some((event) => event.kind === "started")) {
      play("backToWork");
    }
  }, [fleet, committedCombo]);

  const day =
    fleet === null ? null : ceoLiveDay(fleet, { peakWorking: seenPeak, bestStreak: seenCombo });
  const peakHigh =
    fleet === null || day === null
      ? 0
      : Math.max(day.records.peakWorking?.value ?? 0, day.today.peakWorking, fleet.working.length);
  return (
    <View className="gap-2 overflow-visible" style={{ zIndex: 10, elevation: 10 }}>
      {/* Nothing arrives until the server has read every thread: no "0 working", and the dots
          already working when the fleet arrives appear without popping in. */}
      {fleet === null ? (
        <View className="h-9" />
      ) : (
        <CeoFleetStrip
          working={fleet.working}
          line={line}
          peakHigh={peakHigh}
          newHigh={!celebrationOver && celebration?.record === "peakWorking"}
          colors={colors}
        />
      )}
      <View className="flex-row items-center gap-1">
        <View className="min-w-0 flex-1">
          {fleet === null ? null : <CeoBurnGauge fleet={fleet} colors={colors} />}
        </View>
        {liveCombo >= 2 ? (
          <CeoComboCounter combo={combo} colors={colors} reduceMotion={reduceMotion} />
        ) : null}
        {fleet === null ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Today and best days`}
            accessibilityState={{ expanded: recordsOpen }}
            hitSlop={8}
            onPress={() => setRecordsOpen(!recordsOpen)}
            className="size-9 items-center justify-center active:opacity-60"
          >
            <SymbolView name="trophy" size={18} tintColorClassName="accent-foreground" />
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={muted ? gt`Turn CTO mode sounds on` : gt`Mute CTO mode sounds`}
          accessibilityState={{ selected: muted, disabled: !preferencesLoaded }}
          disabled={!preferencesLoaded}
          hitSlop={8}
          onPress={() => void savePreferences({ ceoSoundsMuted: !muted })}
          className="size-9 items-center justify-center active:opacity-60"
        >
          <SymbolView
            name={muted ? "speaker.slash" : "speaker.wave.2"}
            size={18}
            tintColorClassName="accent-foreground"
          />
        </Pressable>
      </View>
      {recordsOpen && day !== null ? (
        <CeoRecordsPanel day={day} colors={colors} reduceMotion={reduceMotion} />
      ) : null}
      {/* Under the header, over the card's top edge: beside the count it would cover the count. */}
      <View
        pointerEvents="none"
        className="absolute top-full right-0 left-0 mt-2 items-center"
        style={{ zIndex: 12, elevation: 12 }}
      >
        {celebration === null || celebrationOver ? null : (
          <CeoCelebrationPill
            key={celebration.id}
            celebration={celebration}
            colors={colors}
            reduceMotion={reduceMotion}
          />
        )}
      </View>
    </View>
  );
}
