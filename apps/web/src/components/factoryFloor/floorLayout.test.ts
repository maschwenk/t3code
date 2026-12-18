import { describe, expect, it } from "vite-plus/test";

import {
  MANAGER_TRAVELLER_ID,
  MAX_TOSSES,
  NO_MOTION,
  STATION_CAPACITY,
  assignSeats,
  planTravel,
  redirectWalk,
  settleTravel,
  type Keyframe,
  type Motion,
  type Placements,
} from "./floorLayout";
import { EMPTY_FLOOR_STATE, type FloorState } from "./floorState";

const task = (id: string) => ({ id, title: `Task ${id}` });

function step(seats: Placements, from: FloorState, to: FloorState, motion: Motion) {
  const next = assignSeats(seats, to);
  return { seats: next, motion: planTravel(seats, next, from.friction, to.friction, motion) };
}

function poseAt(keyframes: readonly Keyframe[], t: number) {
  const index = keyframes.findIndex((frame) => frame.t > t);
  const from = keyframes[index - 1]!;
  const to = keyframes[index]!;
  const f = (t - from.t) / (to.t - from.t);
  return { x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f };
}

function speeds(keyframes: readonly Keyframe[]) {
  return keyframes
    .slice(1)
    .map(
      (frame, index) =>
        Math.hypot(frame.x - keyframes[index]!.x, frame.y - keyframes[index]!.y) /
        (frame.t - keyframes[index]!.t),
    );
}

describe("planTravel", () => {
  it("walks no more robots back to the mail cart than it has envelopes for", () => {
    const tasks = Array.from({ length: 20 }, (_, index) => task(`t${index}`));
    const busy = { ...EMPTY_FLOOR_STATE, working: tasks };
    const seats = assignSeats(new Map(), busy);

    const { motion } = step(seats, busy, { ...EMPTY_FLOOR_STATE, queued: tasks }, NO_MOTION);

    expect(motion.travellers).toHaveLength(STATION_CAPACITY.queued);
  });

  it("re-routes a robot sent elsewhere mid-walk from where it stands, at one steady speed", () => {
    const [fix, docs] = [task("fix"), task("docs")];
    const start = { ...EMPTY_FLOOR_STATE, queued: [docs, fix] };
    const picked = { ...start, queued: [docs], working: [fix] };
    const first = step(assignSeats(new Map(), start), start, picked, NO_MOTION);
    const abandoned = first.motion.travellers.find((traveller) => traveller.id === "fix")!;
    const elapsed = abandoned.keyframes.at(-1)!.t * 0.8;
    const pose = poseAt(abandoned.keyframes, elapsed);

    // Another robot starts walking first, which would delay a new walk; a redirect starts now.
    const reviewed = { ...picked, queued: [], working: [docs], reviewing: [fix] };
    const second = step(first.seats, picked, reviewed, first.motion);
    const redirected = second.motion.travellers.find((traveller) => traveller.id === "fix")!;
    expect(redirected.keyframes[0]!.t).toBe(0);

    const route = redirectWalk(abandoned.keyframes, elapsed, pose, redirected.destination!);
    expect(route[0]).toMatchObject({ ...pose, t: 0 });
    expect(route.at(-1)).toMatchObject(redirected.destination!.at);
    const abandonedSeat = abandoned.keyframes.at(-1)!;
    expect(route).not.toContainEqual(
      expect.objectContaining({ x: abandonedSeat.x, y: abandonedSeat.y }),
    );
    const [speed, ...rest] = speeds(route);
    for (const other of rest) expect(other).toBeCloseTo(speed!, 9);
  });

  it("queues complaints that arrive while the manager is out and tosses them on the next trip", () => {
    const reports = Array.from({ length: 5 }, (_, index) => task(`f${index}`));
    const quiet = EMPTY_FLOOR_STATE;
    const seats = assignSeats(new Map(), quiet);
    const one = { ...quiet, friction: reports.slice(0, 1) };
    const trip = step(seats, quiet, one, NO_MOTION).motion;
    expect(trip.travellers.map((traveller) => traveller.id)).toEqual([
      MANAGER_TRAVELLER_ID,
      "floor:toss:f0",
    ]);

    const all = { ...quiet, friction: reports };
    const waiting = step(seats, one, all, trip).motion;
    expect(waiting.travellers).toEqual(trip.travellers);
    expect(waiting.tossQueue.map((report) => report.id)).toEqual(["f1", "f2", "f3"]);
    expect(waiting.tossQueue).toHaveLength(MAX_TOSSES);

    const back = settleTravel(waiting, ["floor:toss:f0", MANAGER_TRAVELLER_ID]);
    expect(back.tossQueue).toEqual([]);
    expect(back.travellers.map((traveller) => traveller.id)).toEqual([
      MANAGER_TRAVELLER_ID,
      "floor:toss:f1",
      "floor:toss:f2",
      "floor:toss:f3",
    ]);
  });

  it("keeps the same seating and motion when a new state lists the same items", () => {
    const state = { ...EMPTY_FLOOR_STATE, working: [task("a"), task("b")], queued: [task("c")] };
    const seats = assignSeats(new Map(), state);
    const copy = structuredClone(state);

    expect(assignSeats(seats, copy)).toBe(seats);
    expect(planTravel(seats, seats, state.friction, copy.friction, NO_MOTION)).toBe(NO_MOTION);
  });
});
