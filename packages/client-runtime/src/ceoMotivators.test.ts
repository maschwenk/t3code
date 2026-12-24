import type {
  CeoDay,
  CeoFleetStats,
  CeoLine,
  CeoNote,
  CeoPlanBurn,
} from "@t3tools/contracts/ceoMode";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  ceoCombo,
  ceoLaunchOutcome,
  ceoLiveDay,
  type CeoMotivatorMemory,
  ceoPlanGauges,
  ceoPlanGaugeText,
  stepCeoMotivators,
} from "./ceoMotivators.ts";

const NOW = Date.parse("2026-12-11T16:00:00.000Z");
const TODAY = "2026-12-11";
const ago = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - seconds * 1000));

const note = (kind: CeoNote["kind"], id: string, secondsAgo: number, threadId = "t1"): CeoNote => ({
  id,
  at: ago(secondsAgo),
  threadId: ThreadId.make(threadId),
  title: "Fix the login test",
  kind,
  text: "Sent: Merge the fix",
});

const line = (
  notes: ReadonlyArray<CeoNote>,
  pendingCommitsInSeconds: ReadonlyArray<number> = [],
): Pick<CeoLine, "notes" | "pending"> => ({
  notes,
  pending: pendingCommitsInSeconds.map((seconds, index) => ({
    actionId: `ceo-${index}`,
    threadId: ThreadId.make(`pending-${index}`),
    title: "Ship the docs",
    summary: "Sent: Ship it",
    commitsAt: ago(-seconds),
  })),
});

const threads = (count: number) => Array.from({ length: count }, (_, index) => `t${index + 1}`);

const fleet = (
  working: ReadonlyArray<string>,
  overrides: {
    readonly today?: Partial<CeoDay>;
    readonly records?: Partial<CeoFleetStats["records"]>;
  } = {},
): CeoFleetStats => ({
  asOf: ago(0),
  working: working.map((threadId, index) => ({
    threadId: ThreadId.make(threadId),
    projectId: ProjectId.make("p1"),
    title: threadId,
    startedAt: ago(3600 - index),
  })),
  tokensPerMinute: 410_000,
  tokenWindowMinutes: 15,
  tokensCountedSince: ago(7200),
  plans: [],
  streak: 0,
  today: {
    day: TODAY,
    peakWorking: 0,
    workingHours: 0,
    cardsAnswered: 0,
    bestStreak: 0,
    ...overrides.today,
  },
  records: { peakWorking: null, workingHours: null, bestStreak: null, ...overrides.records },
});

function run(
  steps: ReadonlyArray<{ readonly fleet: CeoFleetStats; readonly combo?: number }>,
): ReadonlyArray<ReadonlyArray<unknown>> {
  let memory: CeoMotivatorMemory | null = null;
  return steps.map((step) => {
    const next = stepCeoMotivators(memory, step.fleet, step.combo ?? 0);
    memory = next.memory;
    return next.events.filter((event) => event.kind === "record");
  });
}

describe("ceoCombo", () => {
  it("counts answers a minute or less apart, live until a minute after the last one", () => {
    const notes = [
      note("sent", "n0", 290),
      note("sent", "n1", 200),
      note("sent", "n2", 150),
      note("undone", "n3", 120),
      note("sent", "n4", 100),
      note("sent", "n5", 45),
    ];
    expect(ceoCombo(line(notes), null)).toEqual({
      count: 4,
      committed: 4,
      breaksAtMs: NOW + 15_000,
    });
  });

  it("counts an answer still in its undo window at once, but not as committed", () => {
    expect(ceoCombo(line([note("sent", "n1", 20)], [4]), null)).toEqual({
      count: 2,
      committed: 1,
      breaksAtMs: NOW + 64_000,
    });
  });

  it("counts a committing answer once while the fleet is ahead of the line", () => {
    // On a commit the server sends the fleet with its grown streak first, then the line that
    // turns the pending action into a `sent` note.
    const afterCommit = { asOf: ago(0), streak: 2 };
    const fleetFirst = line([note("sent", "n1", 20)], [-0.01]);
    expect(ceoCombo(fleetFirst, afterCommit)).toEqual({
      count: 2,
      committed: 1,
      breaksAtMs: NOW - 10 + 60_000,
    });
    const lineCaughtUp = line([note("sent", "n1", 20), note("sent", "n2", 0, "pending-0")]);
    expect(ceoCombo(lineCaughtUp, afterCommit)).toEqual({
      count: 2,
      committed: 2,
      breaksAtMs: NOW + 60_000,
    });
  });

  it("keeps the server's count once the line has dropped the combo's first answers", () => {
    const notes = [note("sent", "n1", 30), note("sent", "n2", 20), note("sent", "n3", 10)];
    const server = { asOf: ago(15), streak: 25 };
    expect(ceoCombo(line(notes), server).count).toBe(26);
    // A server streak from before a break belongs to an older combo.
    expect(ceoCombo(line([note("sent", "n4", 10)]), { asOf: ago(100), streak: 7 }).count).toBe(1);
    expect(ceoCombo(null, { asOf: ago(5), streak: 4 })).toEqual({
      count: 4,
      committed: 4,
      breaksAtMs: null,
    });
    // Newer notes of other kinds pushed every `sent` note out of the line.
    const others = line([note("started_running", "s1", 30), note("stale", "s2", 20)]);
    expect(ceoCombo(others, { asOf: ago(5), streak: 4 })).toEqual({
      count: 4,
      committed: 4,
      breaksAtMs: null,
    });
  });
});

describe("stepCeoMotivators", () => {
  it("only sets a baseline when CEO mode opens or a new day starts", () => {
    const earlierBest = { records: { peakWorking: { value: 25, day: "2026-12-09" } } };
    expect(
      run([
        { fleet: fleet(threads(30), earlierBest), combo: 9 },
        { fleet: fleet(threads(40), { today: { day: "2026-12-12" } }) },
      ]),
    ).toEqual([[], []]);
  });

  it("celebrates each new high for threads working at once, once, from three threads up", () => {
    const best = (value: number, day: string) => ({ records: { peakWorking: { value, day } } });
    expect(
      run([
        { fleet: fleet(threads(1)) },
        { fleet: fleet(threads(2)) },
        { fleet: fleet(threads(3)) },
        { fleet: fleet(threads(25), best(3, TODAY)) },
        // The server's records catch up on its next tick.
        { fleet: fleet(threads(25), best(25, TODAY)) },
        { fleet: fleet(threads(24), best(25, TODAY)) },
        { fleet: fleet(threads(26), best(25, TODAY)) },
      ]),
    ).toEqual([
      [],
      [],
      [{ kind: "record", record: "peakWorking", value: 3, previous: 2 }],
      [{ kind: "record", record: "peakWorking", value: 25, previous: 3 }],
      [],
      [],
      [{ kind: "record", record: "peakWorking", value: 26, previous: 25 }],
    ]);
  });

  it("celebrates working hours once, when today passes the best earlier day", () => {
    const earlier = { value: 40, day: "2026-12-10" };
    const day = (workingHours: number, record = earlier) => ({
      fleet: fleet(threads(5), { today: { workingHours }, records: { workingHours: record } }),
    });
    expect(run([day(39.5), day(40), day(40.2), day(41, { value: 41, day: TODAY })])).toEqual([
      [],
      [],
      [{ kind: "record", record: "workingHours", value: 40.2, previous: 40 }],
      [],
    ]);
    // Today already held the record when CEO mode opened.
    const held = { value: 50, day: TODAY };
    expect(run([day(50, held), day(52, held)])).toEqual([[], []]);
    // After a best day under an hour, today has to pass an hour as well.
    const short = { value: 0.5, day: "2026-12-10" };
    expect(run([0.2, 0.6, 0.9, 1.2, 1.5].map((hours) => day(hours, short)))).toEqual([
      [],
      [],
      [],
      [{ kind: "record", record: "workingHours", value: 1.2, previous: 0.5 }],
      [],
    ]);
  });

  it("celebrates a combo past the best combo once per combo", () => {
    const best = { records: { bestStreak: { value: 6, day: "2026-12-08" } } };
    const step = (combo: number) => ({ fleet: fleet(threads(5), best), combo });
    expect(run([0, 5, 6, 7, 8, 0, 7, 8, 9].map(step))).toEqual([
      [],
      [],
      [],
      [{ kind: "record", record: "bestStreak", value: 7, previous: 6 }],
      [],
      [],
      [],
      [],
      [{ kind: "record", record: "bestStreak", value: 9, previous: 8 }],
    ]);
  });

  it("celebrates and records only committed answers, so an undone answer leaves no record", () => {
    const best = { records: { bestStreak: { value: 6, day: "2026-12-08" } } };
    const server = (streak: number, secondsAgo: number) => ({
      ...fleet(threads(5), best),
      asOf: ago(secondsAgo),
      streak,
    });
    const sixSent = Array.from({ length: 6 }, (_, index) =>
      note("sent", `n${index}`, 60 - index * 10, `t${index}`),
    );
    const undone = note("undone", "u6", 3, "pending-0");
    const steps = [
      { line: line(sixSent), fleet: server(6, 10) },
      // The seventh answer, still undoable: shown at once, not celebrated.
      { line: line(sixSent, [4]), fleet: server(6, 10) },
      { line: line([...sixSent, undone]), fleet: server(6, 10) },
      // A seventh answer that commits.
      { line: line([...sixSent, undone, note("sent", "n6", 0, "t6")]), fleet: server(7, 0) },
    ];
    let memory: CeoMotivatorMemory | null = null;
    const seen = steps.map((step) => {
      const combo = ceoCombo(step.line, step.fleet);
      const next = stepCeoMotivators(memory, step.fleet, combo.committed);
      memory = next.memory;
      return {
        shown: combo.count,
        best: next.memory.seenToday.bestStreak,
        records: next.events.filter((event) => event.kind === "record"),
      };
    });
    expect(seen).toEqual([
      { shown: 6, best: 6, records: [] },
      { shown: 7, best: 6, records: [] },
      { shown: 6, best: 6, records: [] },
      {
        shown: 7,
        best: 7,
        records: [{ kind: "record", record: "bestStreak", value: 7, previous: 6 }],
      },
    ]);
  });

  it("reports threads that started and stopped since the last update", () => {
    const best = { records: { peakWorking: { value: 12, day: "2026-12-09" } } };
    const first = stepCeoMotivators(null, fleet(["t1", "t2"], best), 0);
    expect(stepCeoMotivators(first.memory, fleet(["t2", "t3", "t4"], best), 0).events).toEqual([
      { kind: "started", threadIds: ["t3", "t4"] },
      { kind: "stopped", threadIds: ["t1"] },
    ]);
  });
});

describe("ceoLiveDay", () => {
  it("shows a record the client just celebrated before the server's next tick counts it", () => {
    const day = {
      today: { peakWorking: 15, bestStreak: 4, workingHours: 31 },
      records: {
        peakWorking: { value: 16, day: "2026-12-08" },
        workingHours: { value: 38.5, day: "2026-12-09" },
        bestStreak: { value: 6, day: "2026-12-10" },
      },
    };
    const server = fleet(threads(15), day);
    let memory = stepCeoMotivators(null, server, 0).memory;
    memory = stepCeoMotivators(memory, fleet(threads(17), day), 7).memory;
    // The count drops again before the tick; today's peak stays where this client saw it.
    memory = stepCeoMotivators(memory, server, 0).memory;
    expect(ceoLiveDay(server, memory.seenToday)).toEqual({
      today: { ...server.today, peakWorking: 17, bestStreak: 7 },
      records: {
        peakWorking: { value: 17, day: TODAY },
        workingHours: { value: 38.5, day: "2026-12-09" },
        bestStreak: { value: 7, day: TODAY },
      },
    });
    // Once the server has caught up, its numbers show as they are.
    expect(ceoLiveDay(server, { peakWorking: 15, bestStreak: 4 })).toBe(server);
  });
});

describe("ceoLaunchOutcome", () => {
  const launch = { threadId: "t1", launchedAtMs: NOW, knownNoteIds: new Set(["n-old"]) };

  it("lands when the thread starts, and is cancelled only by an undo or refusal after the answer", () => {
    expect(ceoLaunchOutcome(launch, new Set(["t1"]), [])).toBe("landed");
    expect(ceoLaunchOutcome(launch, new Set(), [note("undone", "n-old", 30)])).toBe("waiting");
    expect(ceoLaunchOutcome(launch, new Set(), [note("sent", "n-new", 0)])).toBe("waiting");
    for (const kind of ["undone", "stale", "failed"] as const) {
      expect(ceoLaunchOutcome(launch, new Set(), [note(kind, "n-new", 0)])).toBe("cancelled");
    }
    expect(ceoLaunchOutcome(launch, new Set(), [note("undone", "n-new", 0, "t2")])).toBe("waiting");
  });
});

describe("ceoPlanGauges", () => {
  const plan = (overrides: Partial<CeoPlanBurn> & Pick<CeoPlanBurn, "id" | "driver">) =>
    ({
      label: "Weekly",
      windowKind: "weekly",
      accounts: 1,
      usedPercent: 40,
      elapsedPercent: 50,
      projectedPercent: 80,
      pace: "under",
      resetsAt: ago(-86_400),
      ...overrides,
    }) satisfies CeoPlanBurn;

  it("shows each provider's weekly window, the one landing closest to its limit", () => {
    const gauges = ceoPlanGauges([
      plan({ id: "c:5h", driver: "claudeAgent", windowKind: "session", projectedPercent: 160 }),
      plan({ id: "c:week", driver: "claudeAgent", projectedPercent: 70 }),
      plan({ id: "c:opus", driver: "claudeAgent", usedPercent: 42.6, projectedPercent: 85 }),
      plan({
        id: "x:5h",
        driver: "codex",
        windowKind: "session",
        usedPercent: 10,
        projectedPercent: 30,
      }),
    ]);
    expect(
      gauges.map((gauge) => [gauge.plan.id, gauge.used, gauge.projected, gauge.unused]),
    ).toEqual([
      ["c:opus", 43, 85, 15],
      ["x:5h", 10, 30, 70],
    ]);
  });

  it("glows under pace and says where use lands at the reset", () => {
    const text = (overrides: Partial<CeoPlanBurn>) => {
      const [gauge] = ceoPlanGauges([plan({ id: "c:week", driver: "claudeAgent", ...overrides })]);
      return [gauge!.glow, gauge!.projected, ceoPlanGaugeText(gauge!)];
    };
    expect(text({})).toEqual([true, 80, "On pace for 80%, 20% left unused"]);
    expect(text({ pace: "on", projectedPercent: 98 })).toEqual([false, 98, "On pace for 98%"]);
    expect(text({ pace: "ahead", usedPercent: 65, projectedPercent: 130 })).toEqual([
      false,
      100,
      "On pace for 130%, runs out before the reset",
    ]);
    expect(text({ pace: null, elapsedPercent: null, projectedPercent: null })).toEqual([
      false,
      null,
      "40% used",
    ]);
  });
});
