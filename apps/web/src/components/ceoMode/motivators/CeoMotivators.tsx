import type { CeoFleetStats, CeoLine } from "@t3tools/contracts/ceoMode";
import {
  type CeoMotivatorMemory,
  ceoCombo,
  ceoLiveDay,
  stepCeoMotivators,
} from "@t3tools/client-runtime/ceo-motivators";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { useGT } from "gt-react";
import { Volume2Icon, VolumeXIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { CeoBurnGauge } from "./CeoBurnGauge";
import { CeoFleetStrip } from "./CeoFleetStrip";
import {
  playCeoCue,
  setCeoSoundsMuted,
  unlockCeoAudio,
  useCeoSoundsMuted,
} from "./ceoMotivatorAudio";
import { type CeoCelebration, CeoCelebrationPill, CeoComboCounter, CeoRecords } from "./CeoStreaks";

const CELEBRATION_MS = 4_500;

export interface CeoMotivatorsProps {
  /** The latest `fleet` item from `ceo.subscribe`; null until the first one arrives. */
  readonly fleet: CeoFleetStats | null;
  /** The latest `line` item. With it the combo counts an answer the moment it is made. */
  readonly line: CeoLine | null;
  readonly className?: string;
}

/**
 * CTO mode's header: the fleet strip, the burn gauge, the combo, today's records and a mute
 * button. Mount it once per CTO mode view; it plays its own sounds and celebrations.
 */
export function CeoMotivators({ fleet, line, className }: CeoMotivatorsProps) {
  const gt = useGT();
  const muted = useCeoSoundsMuted();
  const combo = ceoCombo(line, fleet);
  const comboEnd = deadlineStore(combo.breaksAtMs);
  const comboOver = useSyncExternalStore(comboEnd.subscribe, comboEnd.getSnapshot);
  const liveCombo = comboOver ? 0 : combo.count;
  // Records and celebrations wait for the undo window: an answer taken back must leave no trace.
  const committedCombo = comboOver ? 0 : combo.committed;
  const memory = useRef<CeoMotivatorMemory | null>(null);
  const [seenPeak, setSeenPeak] = useState(0);
  const [seenCombo, setSeenCombo] = useState(0);
  const [celebration, setCelebration] = useState<CeoCelebration | null>(null);
  const celebrationEnd = deadlineStore(celebration?.untilMs ?? null);
  const celebrationOver = useSyncExternalStore(
    celebrationEnd.subscribe,
    celebrationEnd.getSnapshot,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays each fleet update's sound once through Web Audio, starts the record celebration that goes with it and keeps today's numbers as seen here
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
      playCeoCue("newHigh");
    } else if (step.events.some((event) => event.kind === "started")) {
      playCeoCue("backToWork");
    }
  }, [fleet, committedCombo]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- browsers allow audio only after a gesture, so the first tap or key while CTO mode is open unlocks it
  useEffect(() => {
    const options = { capture: true, passive: true };
    window.addEventListener("pointerdown", unlockCeoAudio, options);
    window.addEventListener("keydown", unlockCeoAudio, options);
    return () => {
      window.removeEventListener("pointerdown", unlockCeoAudio, options);
      window.removeEventListener("keydown", unlockCeoAudio, options);
    };
  }, []);

  const day =
    fleet === null ? null : ceoLiveDay(fleet, { peakWorking: seenPeak, bestStreak: seenCombo });
  const peakHigh =
    fleet === null || day === null
      ? 0
      : Math.max(day.records.peakWorking?.value ?? 0, day.today.peakWorking, fleet.working.length);
  return (
    <section
      aria-label={gt`Fleet`}
      className={cn("@container/ceo relative flex min-w-0 flex-col gap-2", className)}
    >
      {/* The server sends nothing until it has read every thread; "0 working" would be wrong. */}
      {fleet === null ? (
        <div className="h-8" />
      ) : (
        <CeoFleetStrip
          working={fleet.working}
          line={line}
          peakHigh={peakHigh}
          newHigh={!celebrationOver && celebration?.record === "peakWorking"}
        />
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        {fleet === null ? null : <CeoBurnGauge fleet={fleet} />}
        <div className="ml-auto flex items-center gap-1">
          {liveCombo >= 2 ? <CeoComboCounter combo={combo} /> : null}
          {day === null ? null : <CeoRecords day={day} />}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-pressed={muted}
            aria-label={muted ? gt`Turn CTO mode sounds on` : gt`Mute CTO mode sounds`}
            onClick={() => {
              unlockCeoAudio();
              setCeoSoundsMuted(!muted);
            }}
          >
            {muted ? <VolumeXIcon aria-hidden /> : <Volume2Icon aria-hidden />}
          </Button>
        </div>
      </div>
      {/* Beside the count when there is room, under the header when it would cover the count. */}
      <div
        aria-live="polite"
        className="pointer-events-none absolute top-0 right-0 z-10 @max-2xl/ceo:top-full @max-2xl/ceo:mt-2"
      >
        {celebration === null ? null : (
          <CeoCelebrationPill key={celebration.id} celebration={celebration} />
        )}
      </div>
    </section>
  );
}
