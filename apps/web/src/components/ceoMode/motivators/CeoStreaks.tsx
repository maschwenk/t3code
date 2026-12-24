import type { CeoRecord } from "@t3tools/contracts/ceoMode";
import {
  CEO_COMBO_GAP_MS,
  type CeoCombo,
  type CeoDayView,
  type CeoRecordKind,
  ceoRecordText,
} from "@t3tools/client-runtime/ceo-motivators";
import { deadlineStore, secondTick } from "@t3tools/client-runtime/clock";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { FlameIcon, TrophyIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";

const RING = 2 * Math.PI * 9;
const COMBO_TIERS = [
  "border-ceo-fleet/40 bg-ceo-fleet/8 text-ceo-fleet-foreground",
  "border-warning/50 bg-warning-surface text-warning-foreground",
  "border-ceo-fire/55 bg-ceo-fire/10 text-ceo-fire-foreground",
] as const;

/** Answers in a row, with a ring that runs out a minute after the last one. Shown from two up. */
export function CeoComboCounter({ combo }: { readonly combo: CeoCombo }) {
  const gt = useGT();
  // A second's step is too small to see on the ring, so it redraws once a second, not every frame.
  const nowMs = useSyncExternalStore(secondTick.subscribe, secondTick.getSnapshot);
  const left =
    combo.breaksAtMs === null
      ? 1
      : Math.min(1, Math.max(0, (combo.breaksAtMs - nowMs) / CEO_COMBO_GAP_MS));
  const tier = combo.count >= 10 ? 2 : combo.count >= 5 ? 1 : 0;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={gt`${{ count: combo.count }} answers in a row`}
          className={cn(
            "inline-flex h-8 items-center gap-1 rounded-full border py-1 pr-3 pl-1",
            COMBO_TIERS[tier],
          )}
        />
      }
      label={gt`Answers in a row, each within a minute of the last. Answer the next card before the ring runs out.`}
    >
      <svg aria-hidden viewBox="0 0 24 24" className="size-6 -rotate-90">
        <circle
          cx="12"
          cy="12"
          r="9"
          fill="none"
          strokeWidth="3"
          className="stroke-current opacity-20"
        />
        <circle
          cx="12"
          cy="12"
          r="9"
          fill="none"
          strokeWidth="3"
          strokeLinecap="round"
          className="stroke-current"
          strokeDasharray={RING}
          strokeDashoffset={RING * (1 - left)}
        />
      </svg>
      {tier === 2 ? <FlameIcon aria-hidden className="size-3.5" /> : null}
      <span
        key={combo.count}
        className="text-sm font-semibold tabular-nums motion-safe:animate-ceo-combo-bump"
      >
        ×{combo.count}
      </span>
    </SharedTooltipTrigger>
  );
}

export interface CeoCelebration {
  readonly id: number;
  readonly record: CeoRecordKind;
  readonly value: number;
  readonly untilMs: number;
}

/** Confetti from the pill, once, on mount. Off with reduced motion. */
function burstConfetti(element: HTMLElement | null): void {
  if (element === null) return;
  const rect = element.getBoundingClientRect();
  void import("canvas-confetti")
    .then(({ default: confetti }) =>
      // A ring around the pill rather than a fountain: the pill sits at the top of the window.
      confetti({
        particleCount: 60,
        spread: 360,
        startVelocity: 20,
        gravity: 0.8,
        ticks: 140,
        scalar: 0.8,
        zIndex: 60,
        colors: ["#38bdf8", "#f59e0b", "#34d399", "#f472b6"],
        origin: {
          x: (rect.x + rect.width / 2) / window.innerWidth,
          y: (rect.y + rect.height / 2) / window.innerHeight,
        },
        disableForReducedMotion: true,
      }),
    )
    .catch(() => undefined);
}

export function CeoCelebrationPill({ celebration }: { readonly celebration: CeoCelebration }) {
  const m = useMessages();
  const end = deadlineStore(celebration.untilMs);
  const over = useSyncExternalStore(end.subscribe, end.getSnapshot);
  if (over) return null;
  return (
    <div
      ref={burstConfetti}
      className="inline-flex items-center gap-2 rounded-full bg-popover px-3 py-1 text-sm font-medium text-popover-foreground shadow-lg ring-1 ring-warning/50 motion-safe:animate-step-in"
    >
      <TrophyIcon aria-hidden className="size-4 text-warning" />
      {ceoRecordText(celebration, m)}
    </div>
  );
}

function RecordRow({
  label,
  today,
  todayDay,
  best,
  format,
}: {
  readonly label: string;
  readonly today: number;
  readonly todayDay: string;
  readonly best: CeoRecord | null;
  readonly format: (value: number) => string;
}) {
  const locale = useLocale();
  const isToday = best !== null && best.value <= today;
  return (
    <tr>
      <th scope="row" className="py-1 pr-4 text-left font-normal text-muted-foreground">
        {label}
      </th>
      <td
        className={cn(
          "py-1 pr-4 text-right tabular-nums",
          isToday && "font-semibold text-warning-foreground",
        )}
      >
        {format(today)}
      </td>
      <td className="py-1 text-right tabular-nums">
        {best === null ? (
          "–"
        ) : best.day === todayDay ? (
          <T>
            <Var>{format(best.value)}</Var> <span className="text-muted-foreground">today</span>
          </T>
        ) : (
          <T>
            <Var>{format(best.value)}</Var>{" "}
            <span className="text-muted-foreground">
              on{" "}
              <Var>
                {new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(
                  Date.parse(`${best.day}T12:00:00`),
                )}
              </Var>
            </span>
          </T>
        )}
      </td>
    </tr>
  );
}

/** Today's numbers against the best day so far. */
export function CeoRecords({ day }: { readonly day: CeoDayView }) {
  const gt = useGT();
  const locale = useLocale();
  const hours = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const { today, records } = day;
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button variant="ghost" size="icon-sm" aria-label={gt`Today and best days`} />}
      >
        <TrophyIcon aria-hidden />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end">
        <table className="text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground">
              <th />
              <th className="pr-4 pb-1 text-right font-medium">
                <T>Today</T>
              </th>
              <th className="pb-1 text-right font-medium">
                <T>Best day</T>
              </th>
            </tr>
          </thead>
          <tbody>
            <RecordRow
              label={gt`Most working at once`}
              today={today.peakWorking}
              todayDay={today.day}
              best={records.peakWorking}
              format={String}
            />
            <RecordRow
              label={gt`Working hours`}
              today={today.workingHours}
              todayDay={today.day}
              best={records.workingHours}
              format={(value) => hours.format(value)}
            />
            <RecordRow
              label={gt`Best combo`}
              today={today.bestStreak}
              todayDay={today.day}
              best={records.bestStreak}
              format={(value) => `×${value}`}
            />
          </tbody>
        </table>
        <p className="mt-2 text-xs text-muted-foreground">
          <T>
            <Var>{today.cardsAnswered}</Var> cards answered today
          </T>
        </p>
      </PopoverPopup>
    </Popover>
  );
}
