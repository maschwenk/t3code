import type {
  CeoFleetStats,
  CeoFleetThread,
  CeoLine,
  CeoNote,
  CeoPlanBurn,
  CeoRecord,
} from "@t3tools/contracts/ceoMode";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** An answer within this long of the one before keeps the combo going, as on the server. */
export const CEO_COMBO_GAP_MS = 60_000;

/**
 * A card answered with `launchCardIntoFleet` waits this long for its thread to start. Actions
 * commit after 5 seconds and the thread starts right after, so a launch this old will not land.
 */
export const CEO_LAUNCH_TTL_MS = 45_000;

/** New records below these values pass without a celebration, so a first day is not all confetti. */
const CELEBRATED_FROM = { peakWorking: 3, workingHours: 1, bestStreak: 3 } as const;

export type CeoRecordKind = keyof typeof CELEBRATED_FROM;

export interface CeoCombo {
  /** Answers in a row, each within a minute of the one before, including ones still undoable. */
  readonly count: number;
  /** Of `count`, answers whose actions committed. Only these set records and earn celebrations. */
  readonly committed: number;
  /** When the combo breaks unless another answer lands; null when only the server's count is known. */
  readonly breaksAtMs: number | null;
}

/**
 * The latest run of answers, live until `breaksAtMs`. Counts the line's `sent` notes and its
 * undo-window actions, so an answer shows the moment it is made. On a commit the server sends the
 * fleet, its streak already grown, before the line that turns the action into a note; an answer
 * the fleet's time has reached is the server's to count, so it is never counted twice.
 */
export function ceoCombo(
  line: Pick<CeoLine, "notes" | "pending"> | null,
  fleet: Pick<CeoFleetStats, "asOf" | "streak"> | null,
): CeoCombo {
  const serverCount = fleet?.streak ?? 0;
  const fromServer = { count: serverCount, committed: serverCount, breaksAtMs: null };
  if (line === null) return fromServer;
  const answers = [
    ...line.notes.flatMap((note) =>
      note.kind === "sent" ? [{ atMs: Date.parse(note.at), pending: false }] : [],
    ),
    ...line.pending.map((action) => ({ atMs: Date.parse(action.commitsAt), pending: true })),
  ]
    .filter((answer) => Number.isFinite(answer.atMs))
    .sort((left, right) => left.atMs - right.atMs);
  const last = answers.at(-1);
  // Twenty newer notes of other kinds can push a live combo's notes out of the line.
  if (last === undefined) return fromServer;
  let first = answers.length - 1;
  while (first > 0 && answers[first]!.atMs - answers[first - 1]!.atMs <= CEO_COMBO_GAP_MS) {
    first -= 1;
  }
  const run = answers.slice(first);
  let count = run.length;
  if (fleet !== null && fleet.streak > 0) {
    const asOfMs = Date.parse(fleet.asOf);
    const countedByServer = run.filter((answer) => answer.atMs <= asOfMs).length;
    // The line keeps only its newest notes, so a long combo's start can be gone from it.
    if (countedByServer > 0) count = Math.max(count, fleet.streak + run.length - countedByServer);
  }
  return {
    count,
    committed: count - run.filter((answer) => answer.pending).length,
    breaksAtMs: last.atMs + CEO_COMBO_GAP_MS,
  };
}

/** What a client remembers between fleet updates to notice threads starting and new records. */
export interface CeoMotivatorMemory {
  readonly day: string;
  readonly workingIds: ReadonlySet<string>;
  /** Most threads working at once that this client knows of: the record, or more seen since. */
  readonly peakHigh: number;
  /** The best earlier day's working hours, until today passes it; null without one. */
  readonly hoursToBeat: number | null;
  /** Best combo known, today's included. */
  readonly bestCombo: number;
  /** The current combo already passed `bestCombo`, so it is not celebrated again. */
  readonly comboCelebrated: boolean;
  /** Today's most working at once and best combo as this client saw them, for `ceoLiveDay`. */
  readonly seenToday: CeoSeenToday;
}

export interface CeoSeenToday {
  readonly peakWorking: number;
  readonly bestStreak: number;
}

export type CeoMotivatorEvent =
  | { readonly kind: "started"; readonly threadIds: ReadonlyArray<string> }
  | { readonly kind: "stopped"; readonly threadIds: ReadonlyArray<string> }
  | {
      readonly kind: "record";
      readonly record: CeoRecordKind;
      readonly value: number;
      readonly previous: number;
    };

function baseline(
  fleet: CeoFleetStats,
  combo: number,
  workingIds: ReadonlySet<string>,
): CeoMotivatorMemory {
  const { records, today } = fleet;
  return {
    day: today.day,
    workingIds,
    peakHigh: Math.max(records.peakWorking?.value ?? 0, today.peakWorking, workingIds.size),
    hoursToBeat:
      records.workingHours !== null && records.workingHours.day !== today.day
        ? records.workingHours.value
        : null,
    bestCombo: Math.max(records.bestStreak?.value ?? 0, today.bestStreak, combo),
    comboCelebrated: false,
    seenToday: {
      peakWorking: Math.max(today.peakWorking, workingIds.size),
      bestStreak: Math.max(today.bestStreak, combo),
    },
  };
}

/**
 * Compares a fleet update, and the combo's committed answers (`CeoCombo.committed`), to what the
 * client saw before. The first update and the first of a new day only set a baseline, so opening
 * CEO mode celebrates nothing. Threads working at once and the combo are compared as the client
 * sees them, ahead of the server's daily numbers, and the records only raise the bar.
 */
export function stepCeoMotivators(
  memory: CeoMotivatorMemory | null,
  fleet: CeoFleetStats,
  combo: number,
): { readonly memory: CeoMotivatorMemory; readonly events: ReadonlyArray<CeoMotivatorEvent> } {
  const workingIds: ReadonlySet<string> = new Set(fleet.working.map((thread) => thread.threadId));
  const events: CeoMotivatorEvent[] = [];
  if (memory !== null) {
    const started = [...workingIds].filter((threadId) => !memory.workingIds.has(threadId));
    const stopped = [...memory.workingIds].filter((threadId) => !workingIds.has(threadId));
    if (started.length > 0) events.push({ kind: "started", threadIds: started });
    if (stopped.length > 0) events.push({ kind: "stopped", threadIds: stopped });
  }
  if (memory === null || memory.day !== fleet.today.day) {
    return { memory: baseline(fleet, combo, workingIds), events };
  }
  const { records, today } = fleet;
  const working = workingIds.size;
  if (working > memory.peakHigh && working >= CELEBRATED_FROM.peakWorking) {
    events.push({
      kind: "record",
      record: "peakWorking",
      value: working,
      previous: memory.peakHigh,
    });
  }
  let hoursToBeat = memory.hoursToBeat;
  // After a best day under an hour, the record is celebrated once today also passes an hour.
  if (
    hoursToBeat !== null &&
    today.workingHours > hoursToBeat &&
    today.workingHours >= CELEBRATED_FROM.workingHours
  ) {
    events.push({
      kind: "record",
      record: "workingHours",
      value: today.workingHours,
      previous: hoursToBeat,
    });
    hoursToBeat = null;
  }
  let comboCelebrated = memory.comboCelebrated && combo > 0;
  if (!comboCelebrated && combo > memory.bestCombo && combo >= CELEBRATED_FROM.bestStreak) {
    events.push({ kind: "record", record: "bestStreak", value: combo, previous: memory.bestCombo });
    comboCelebrated = true;
  }
  return {
    memory: {
      day: today.day,
      workingIds,
      peakHigh: Math.max(memory.peakHigh, working, records.peakWorking?.value ?? 0),
      hoursToBeat,
      bestCombo: Math.max(memory.bestCombo, combo, records.bestStreak?.value ?? 0),
      comboCelebrated,
      seenToday: {
        peakWorking: Math.max(memory.seenToday.peakWorking, working, today.peakWorking),
        bestStreak: Math.max(memory.seenToday.bestStreak, combo, today.bestStreak),
      },
    },
    events,
  };
}

export type CeoDayView = Pick<CeoFleetStats, "today" | "records">;

/**
 * Today's numbers and the best days, raised by what this client saw since the server's last
 * 30-second tick, so the records agree with a record the client just celebrated.
 */
export function ceoLiveDay(fleet: CeoDayView, seen: CeoSeenToday | null): CeoDayView {
  const { today, records } = fleet;
  if (
    seen === null ||
    (seen.peakWorking <= today.peakWorking && seen.bestStreak <= today.bestStreak)
  ) {
    return fleet;
  }
  const peakWorking = Math.max(today.peakWorking, seen.peakWorking);
  const bestStreak = Math.max(today.bestStreak, seen.bestStreak);
  const raise = (record: CeoRecord | null, value: number): CeoRecord | null =>
    value > 0 && (record === null || value > record.value) ? { value, day: today.day } : record;
  return {
    today: { ...today, peakWorking, bestStreak },
    records: {
      peakWorking: raise(records.peakWorking, peakWorking),
      workingHours: records.workingHours,
      bestStreak: raise(records.bestStreak, bestStreak),
    },
  };
}

/** The line a new record is celebrated with. */
export function ceoRecordText(
  record: { readonly record: CeoRecordKind; readonly value: number },
  resolve: M = mSource,
): string {
  switch (record.record) {
    case "peakWorking":
      return resolve(msg`New record: ${{ count: record.value }} threads working at once`);
    case "workingHours":
      return resolve(
        msg`New record: ${{ hours: Math.round(record.value * 10) / 10 }} working hours in a day`,
      );
    case "bestStreak":
      return resolve(msg`New best combo: ${{ count: record.value }} answers in a row`);
  }
}

/** The fleet in the order the strip shows it: longest-working first, so a new thread lands last. */
export function ceoFleetOrder(working: ReadonlyArray<CeoFleetThread>): CeoFleetThread[] {
  const startMs = (thread: CeoFleetThread) =>
    thread.startedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(thread.startedAt);
  return [...working].sort(
    (left, right) => startMs(left) - startMs(right) || left.threadId.localeCompare(right.threadId),
  );
}

export interface CeoLaunch {
  readonly threadId: string;
  readonly launchedAtMs: number;
  /** Notes already in the line when the card was answered; only newer ones can cancel it. */
  readonly knownNoteIds: ReadonlySet<string>;
}

const CANCELLING_NOTES: ReadonlySet<CeoNote["kind"]> = new Set(["undone", "stale", "failed"]);

/**
 * Whether an answered card's thread started, its action was undone or refused, or it still waits.
 * A launch still waiting after `CEO_LAUNCH_TTL_MS` will not land.
 */
export function ceoLaunchOutcome(
  launch: CeoLaunch,
  workingIds: ReadonlySet<string>,
  notes: ReadonlyArray<CeoNote>,
): "landed" | "cancelled" | "waiting" {
  if (workingIds.has(launch.threadId)) return "landed";
  return notes.some(
    (note) =>
      note.threadId === launch.threadId &&
      CANCELLING_NOTES.has(note.kind) &&
      !launch.knownNoteIds.has(note.id),
  )
    ? "cancelled"
    : "waiting";
}

const WINDOW_PREFERENCE: Record<CeoPlanBurn["windowKind"], number> = {
  weekly: 0,
  monthly: 1,
  other: 2,
  session: 3,
};

export interface CeoPlanGauge {
  readonly plan: CeoPlanBurn;
  /** Used share of the window, 0 to 100. */
  readonly used: number;
  /** Where use lands at the reset at this pace, clamped to 0 to 100 for drawing. */
  readonly projected: number | null;
  /** Allowance left unused at the reset at this pace, in percent; null unless some is. */
  readonly unused: number | null;
  /** Under pace: allowance will be left at the reset, so there is room for more threads. */
  readonly glow: boolean;
}

const clampPercent = (value: number) => Math.min(100, Math.max(0, Math.round(value)));

/**
 * One gauge per provider: its weekly window when it has one, else its longest window, and of
 * equal windows the one that lands closest to its limit, since that one decides the pace.
 */
export function ceoPlanGauges(plans: ReadonlyArray<CeoPlanBurn>): CeoPlanGauge[] {
  const chosen = new Map<string, CeoPlanBurn>();
  for (const plan of plans) {
    const current = chosen.get(plan.driver);
    if (
      current === undefined ||
      WINDOW_PREFERENCE[plan.windowKind] < WINDOW_PREFERENCE[current.windowKind] ||
      (WINDOW_PREFERENCE[plan.windowKind] === WINDOW_PREFERENCE[current.windowKind] &&
        (plan.projectedPercent ?? plan.usedPercent) >
          (current.projectedPercent ?? current.usedPercent))
    ) {
      chosen.set(plan.driver, plan);
    }
  }
  return [...chosen.values()].map((plan) => {
    const projected = plan.projectedPercent;
    return {
      plan,
      used: clampPercent(plan.usedPercent),
      projected: projected === null ? null : clampPercent(projected),
      unused: projected === null || projected >= 100 ? null : clampPercent(100 - projected),
      glow: plan.pace === "under",
    };
  });
}

/** The gauge's one line: where use lands at the reset, or what is used when that is unknown. */
export function ceoPlanGaugeText(gauge: CeoPlanGauge, resolve: M = mSource): string {
  const projected = gauge.plan.projectedPercent;
  if (projected === null) return resolve(msg`${{ used: gauge.used }}% used`);
  if (gauge.plan.pace === "ahead" || projected > 100) {
    return resolve(msg`On pace for ${{ projected }}%, runs out before the reset`);
  }
  if (gauge.unused !== null && gauge.glow) {
    return resolve(msg`On pace for ${{ projected }}%, ${{ unused: gauge.unused }}% left unused`);
  }
  return resolve(msg`On pace for ${{ projected }}%`);
}
