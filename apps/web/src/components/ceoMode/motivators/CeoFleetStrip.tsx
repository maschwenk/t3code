import type { CeoFleetThread, CeoLine } from "@t3tools/contracts/ceoMode";
import {
  CEO_LAUNCH_TTL_MS,
  type CeoLaunch,
  ceoFleetOrder,
  ceoLaunchOutcome,
} from "@t3tools/client-runtime/ceo-motivators";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { T, useGT, Var } from "gt-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "../../../hooks/useStableCallback";
import { cn } from "../../../lib/utils";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { type CeoFleetLaunch, onCeoFleetLaunch } from "./ceoFleetLaunch";

// Past this many, the fleet no longer reads as dots; the rest fold into "+N".
const MAX_DOTS = 60;
// A thread that started this recently pops in; the ones already working when CEO mode opens don't.
const FRESH_START_MS = 10_000;
// Dots glow in turn on the 100 ms grid `animate-ceo-fleet-wave` steps on, cycling every 4 s.
const WAVE_STEP_MS = 100;
const WAVE_SLOTS = 40;

interface StripLaunch extends CeoLaunch {
  readonly id: string;
  readonly title: string;
  readonly from: CeoFleetLaunch["from"];
  /** The flying card reached its dot. */
  readonly flown: boolean;
}

const POP_IN: Keyframe[] = [
  { transform: "scale(0.2)", opacity: 0 },
  { transform: "scale(1.4)", opacity: 1, offset: 0.55 },
  { transform: "scale(1)", opacity: 1 },
];
const IGNITE: Keyframe[] = [
  { transform: "scale(0.7)", boxShadow: "0 0 0 0 var(--ceo-fleet)" },
  { transform: "scale(1.7)", boxShadow: "0 0 0 7px transparent", offset: 0.45 },
  { transform: "scale(1)", boxShadow: "0 0 0 0 transparent" },
];
const CATCH: Keyframe[] = [{ transform: "scale(1.8)" }, { transform: "scale(1)" }];

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Plays once when a dot mounts for a thread that just started, brighter when its card flew in. */
function animateArrival(element: HTMLElement | null): void {
  if (element === null || reducedMotion()) return;
  if (!(Date.now() - Number(element.dataset.startedAt) <= FRESH_START_MS)) return;
  const launched = element.dataset.launched === "true";
  element.animate(launched ? IGNITE : POP_IN, {
    duration: launched ? 760 : 460,
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
  });
}

function flyIntoStrip(element: HTMLElement, launch: StripLaunch, landed: () => void): void {
  const target = document.querySelector<HTMLElement>(
    `[data-ceo-launch="${CSS.escape(launch.id)}"]`,
  );
  const to = target?.getBoundingClientRect();
  if (target === null || to === undefined || reducedMotion()) {
    landed();
    return;
  }
  const from = launch.from ?? {
    x: window.innerWidth / 2 - 110,
    y: window.innerHeight - 96,
    width: 220,
    height: 44,
  };
  // The card folds into a chip that still shows its title, then arcs up, takes the fleet's
  // color and shrinks into its dot. Sizes are animated rather than scaled so the text never squashes.
  const box = (centerX: number, centerY: number, width: number, height: number) => ({
    transform: `translate(${centerX - width / 2}px, ${centerY - height / 2}px)`,
    width: `${width}px`,
    height: `${height}px`,
    borderRadius: `${Math.min(16, height / 2)}px`,
  });
  const fromX = from.x + from.width / 2;
  const fromY = from.y + from.height / 2;
  const toX = to.x + to.width / 2;
  const toY = to.y + to.height / 2;
  const chipY = fromY - 12;
  const fleet = getComputedStyle(target).borderTopColor;
  const { backgroundColor: card, boxShadow: lifted } = getComputedStyle(element);
  const glow = `0 0 14px 2px color-mix(in srgb, ${fleet} 60%, transparent)`;
  const first = box(fromX, fromY, from.width, from.height);
  Object.assign(element.style, first);
  const flight = element.animate(
    [
      {
        ...first,
        backgroundColor: card,
        boxShadow: lifted,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      },
      {
        ...box(fromX, chipY, Math.min(from.width, 240), 36),
        backgroundColor: card,
        boxShadow: lifted,
        offset: 0.28,
        easing: "cubic-bezier(0.45, 0, 0.55, 1)",
      },
      {
        ...box(fromX + (toX - fromX) * 0.6, chipY + (toY - chipY) * 0.6 - 28, 40, 20),
        backgroundColor: fleet,
        boxShadow: glow,
        offset: 0.72,
        easing: "cubic-bezier(0.3, 0, 0.2, 1)",
      },
      { ...box(toX, toY, to.width, to.height), backgroundColor: fleet, boxShadow: glow },
    ],
    { duration: 820, fill: "forwards" },
  );
  element
    .querySelector("[data-ghost-title]")
    ?.animate([{ opacity: 1 }, { opacity: 1, offset: 0.3 }, { opacity: 0, offset: 0.5 }], {
      duration: 820,
      fill: "forwards",
    });
  void flight.finished.then(() => {
    target.animate(CATCH, { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    landed();
  }, landed);
}

function LaunchGhost({
  launch,
  onLanded,
}: {
  readonly launch: StripLaunch;
  readonly onLanded: (launchId: string) => void;
}) {
  return createPortal(
    <div
      aria-hidden
      ref={(element) => {
        if (element === null || element.dataset.flying === "true") return;
        element.dataset.flying = "true";
        flyIntoStrip(element, launch, () => onLanded(launch.id));
      }}
      className="pointer-events-none fixed top-0 left-0 z-50 flex items-center justify-center overflow-hidden border border-ceo-fleet/40 bg-card text-sm font-medium text-foreground shadow-xl"
    >
      <span data-ghost-title className="min-w-0 truncate px-3">
        {launch.title}
      </span>
    </div>,
    document.body,
  );
}

function FleetDot({
  thread,
  index,
  launched,
}: {
  readonly thread: CeoFleetThread;
  readonly index: number;
  readonly launched: boolean;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span role="listitem" aria-label={thread.title} className="relative inline-flex size-2.5" />
      }
      label={thread.title}
    >
      <span
        aria-hidden
        className="absolute -inset-1 rounded-full bg-ceo-fleet/55 opacity-0 blur-xs motion-safe:animate-ceo-fleet-wave"
        style={{ animationDelay: `${(index % WAVE_SLOTS) * WAVE_STEP_MS}ms` }}
      />
      <span
        ref={animateArrival}
        data-started-at={thread.startedAt === null ? undefined : Date.parse(thread.startedAt)}
        data-launched={launched}
        className="relative size-full rounded-full bg-ceo-fleet"
      />
    </SharedTooltipTrigger>
  );
}

function IncomingDot({ launch }: { readonly launch: StripLaunch }) {
  const gt = useGT();
  const expiry = deadlineStore(launch.launchedAtMs + CEO_LAUNCH_TTL_MS);
  const expired = useSyncExternalStore(expiry.subscribe, expiry.getSnapshot);
  if (expired) return null;
  const label = gt`${{ title: launch.title }}, starting`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="listitem"
          aria-label={label}
          data-ceo-launch={launch.id}
          className={cn(
            "inline-flex size-2.5 rounded-full border-2 border-ceo-fleet",
            launch.flown ? "motion-safe:animate-status-pulse" : "opacity-0",
          )}
        />
      }
      label={label}
    />
  );
}

/**
 * One dot per working thread after a big count, then a faint dot for each thread short of the
 * record for most working at once. Cards sent with `launchCardIntoFleet` fly in and wait as
 * hollow dots until their threads start.
 */
export function CeoFleetStrip({
  working,
  line,
  peakHigh,
  newHigh,
}: {
  readonly working: ReadonlyArray<CeoFleetThread>;
  readonly line: CeoLine | null;
  /** Most threads ever working at once, today included. */
  readonly peakHigh: number;
  /** The count just set a new record. */
  readonly newHigh: boolean;
}) {
  const gt = useGT();
  const [launches, setLaunches] = useState<ReadonlyArray<StripLaunch>>([]);
  const ordered = ceoFleetOrder(working);
  const workingIds = new Set(ordered.map((thread) => thread.threadId));
  const notes = line?.notes ?? [];
  const outcomes = launches.map((launch) => ceoLaunchOutcome(launch, workingIds, notes));
  const waiting = launches.filter((_, index) => outcomes[index] === "waiting");
  const landedIds = new Set(
    launches.filter((_, index) => outcomes[index] === "landed").map((launch) => launch.threadId),
  );

  const onLaunch = useStableCallback((launch: CeoFleetLaunch) => {
    const { launchedAtMs } = launch;
    setLaunches((current) => [
      ...current.filter(
        (entry) =>
          entry.threadId !== launch.threadId &&
          ceoLaunchOutcome(entry, workingIds, notes) === "waiting" &&
          launchedAtMs - entry.launchedAtMs <= CEO_LAUNCH_TTL_MS,
      ),
      {
        ...launch,
        id: `${launch.threadId}:${launchedAtMs}`,
        launchedAtMs,
        knownNoteIds: new Set(notes.map((note) => note.id)),
        flown: false,
      },
    ]);
  });
  const onLanded = useStableCallback((launchId: string) => {
    setLaunches((current) =>
      current.map((launch) => (launch.id === launchId ? { ...launch, flown: true } : launch)),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens, while mounted, for cards the card views send up into the strip
  useEffect(() => onCeoFleetLaunch(onLaunch), [onLaunch]);

  const shown = ordered.slice(0, MAX_DOTS);
  const ghosts = Math.max(
    0,
    Math.min(MAX_DOTS - shown.length, peakHigh - ordered.length) - waiting.length,
  );
  return (
    <div className="flex min-w-0 items-center gap-4">
      <div className="flex shrink-0 items-baseline gap-1.5">
        <span
          key={ordered.length}
          className={cn(
            "text-3xl leading-none font-semibold tracking-tight tabular-nums transition-colors duration-700 motion-safe:animate-step-in",
            newHigh && "text-ceo-fleet-foreground",
          )}
        >
          {ordered.length}
        </span>
        <span className="text-sm text-muted-foreground">
          {gt({ context: "threads working right now, after a count" })`working`}
        </span>
      </div>
      <div
        role="list"
        aria-label={gt`Working threads`}
        className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
      >
        {shown.map((thread, index) => (
          <FleetDot
            key={thread.threadId}
            thread={thread}
            index={index}
            launched={landedIds.has(thread.threadId)}
          />
        ))}
        {waiting.map((launch) => (
          <IncomingDot key={launch.id} launch={launch} />
        ))}
        {Array.from({ length: ghosts }, (_, index) => (
          <span
            key={index}
            aria-hidden
            className="size-2.5 rounded-full border border-dashed border-muted-foreground/45"
          />
        ))}
        {ordered.length > shown.length ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            +{ordered.length - shown.length}
          </span>
        ) : null}
      </div>
      {peakHigh > ordered.length ? (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          <T>
            record <Var>{peakHigh}</Var>
          </T>
        </span>
      ) : null}
      {waiting
        .filter((launch) => !launch.flown)
        .map((launch) => (
          <LaunchGhost key={launch.id} launch={launch} onLanded={onLanded} />
        ))}
    </div>
  );
}
