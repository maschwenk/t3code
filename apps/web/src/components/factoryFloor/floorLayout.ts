import type { FloorItem, FloorState, FloorStation } from "./floorState";

/** Floor coordinates in tiles: x runs along the right-hand back wall, y along the left one. */
export interface WorldPoint {
  readonly x: number;
  readonly y: number;
}

export const FLOOR_WIDTH = 22;
export const FLOOR_DEPTH = 12.5;
export const WALL_HEIGHT = 3;
/** Robots walk between stations along this line in front of the back rooms. */
const CORRIDOR_Y = 5.8;

export const VIEW_BOX = { x: -212, y: -64, width: 576, height: 352 } as const;

/** Isometric projection of a floor point `z` tiles above the floor, in view box units. */
export function project(x: number, y: number, z = 0): readonly [number, number] {
  return [(x - y) * 16, (x + y) * 8 - z * 18];
}

export function points(...corners: ReadonlyArray<readonly [number, number, number]>): string {
  return corners.map(([x, y, z]) => project(x, y, z).join(",")).join(" ");
}

interface Slot {
  readonly at: WorldPoint;
  /** Walkway from the corridor to `at`; the first point is on the corridor. */
  readonly approach: readonly WorldPoint[];
}

function columnSlot(at: WorldPoint, columnX: number): Slot {
  return {
    at,
    approach: [
      { x: columnX, y: CORRIDOR_Y },
      { x: columnX, y: at.y },
    ],
  };
}

export const DESKS: readonly WorldPoint[] = [7.4, 10].flatMap((y) =>
  [6.8, 9, 11.2, 13.4].map((x) => ({ x, y })),
);
export const DESK_SIZE = { w: 1.7, d: 0.9 } as const;

export const CONFERENCE_TABLE = { x: 16.3, y: 2, w: 3.6, d: 1.1 } as const;
const CONFERENCE_SEAT_X = [16.9, 18.1, 19.3];
const CONFERENCE_BACK_Y = 1.45;
const CONFERENCE_FRONT_Y = 3.65;

export const PALLETS: readonly WorldPoint[] = [0.9, 2.5].flatMap((y) =>
  [9, 10.6, 12.2].map((x) => ({ x, y })),
);
export const PALLET_SIZE = 1.1;

export const COFFEE_TABLE = { x: 17.8, y: 9.6, w: 1.8, d: 0.8 } as const;
const BREAK_X = [17.6, 19, 20.4];
const BREAK_BACK_Y = 8.8;
const BREAK_FRONT_Y = 11.2;

export const MAIL_CART = { x: 1.2, y: 8.2, w: 1.4, d: 0.9 } as const;
export const TRASH_CAN = { x: 5.4, y: 6.2, size: 0.55 } as const;
export const MANAGER_SEAT: WorldPoint = { x: 2.5, y: 1.9 };
const MANAGER_DOOR_X = 4.8;
const TOSS_SPOT: WorldPoint = { x: MANAGER_DOOR_X, y: 6.3 };

const SLOTS: Record<Exclude<FloorStation, "friction">, readonly Slot[]> = {
  queued: [columnSlot({ x: 3.1, y: 8.65 }, 3.1)],
  working: DESKS.map((desk) => columnSlot({ x: desk.x + 0.85, y: desk.y - 0.45 }, desk.x - 0.25)),
  reviewing: [CONFERENCE_BACK_Y, CONFERENCE_FRONT_Y].flatMap((y) =>
    CONFERENCE_SEAT_X.map((x) => columnSlot({ x, y }, 15.85)),
  ),
  // A line along the office's side glass, first in line nearest the corridor.
  needsYou: [4.6, 3.8, 3, 2.2].map((y) => ({
    at: { x: 6.45, y },
    approach: [{ x: 6.45, y: CORRIDOR_Y }],
  })),
  idle: [BREAK_BACK_Y, BREAK_FRONT_Y].flatMap((y) =>
    BREAK_X.map((x) => columnSlot({ x, y }, 16.4)),
  ),
  shipping: PALLETS.map((pallet) => {
    const at = { x: pallet.x + PALLET_SIZE / 2, y: pallet.y + PALLET_SIZE / 2 };
    return { at, approach: [{ x: at.x, y: CORRIDOR_Y }] };
  }),
};

/** How many of a station's items the floor draws; the station's chip still counts them all. */
export const STATION_CAPACITY = {
  queued: 6,
  working: SLOTS.working.length,
  reviewing: SLOTS.reviewing.length,
  needsYou: SLOTS.needsYou.length,
  idle: SLOTS.idle.length,
  shipping: SLOTS.shipping.length,
  friction: 6,
} as const satisfies Record<FloorStation, number>;

export function slotPoint(station: Exclude<FloorStation, "friction">, slot: number): WorldPoint {
  return SLOTS[station][slot]!.at;
}

/** Where each station's label chip sits: a floor point and a height in tiles. */
export const CHIP_ANCHORS: Record<FloorStation, readonly [number, number, number]> = {
  queued: [1.9, 8.65, 2.2],
  working: [10.75, 6, 1.3],
  reviewing: [18.2, 2.6, 3.7],
  needsYou: [3, 2.6, 3.7],
  friction: [5.67, 6.47, 2.2],
  idle: [18.4, 7.5, 1.9],
  shipping: [11.3, 2.4, 3.7],
};

export interface Keyframe {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Milliseconds after the move starts. */
  readonly t: number;
}

export interface Traveller {
  readonly id: string;
  readonly kind: "robot" | "manager" | "ball";
  readonly item?: FloorItem | undefined;
  /** Where the item appears when the walk ends; the floor hides it there until then. */
  readonly to: Exclude<FloorStation, "friction"> | null;
  readonly keyframes: readonly Keyframe[];
}

const WALK_TILES_PER_MS = 0.006;
const LONGEST_WALK_MS = 3_200;
const TOSS_MS = 420;
const TOSS_GAP_MS = 320;
const MAX_TOSSES = 3;
const MANAGER_TRAVELLER_ID = "floor:manager";

function walk(path: readonly WorldPoint[], startAt: number): Keyframe[] {
  const route = path.filter(
    (point, index) =>
      index === 0 || point.x !== path[index - 1]!.x || point.y !== path[index - 1]!.y,
  );
  let length = 0;
  for (let index = 1; index < route.length; index++) {
    length += Math.hypot(
      route[index]!.x - route[index - 1]!.x,
      route[index]!.y - route[index - 1]!.y,
    );
  }
  const speed = Math.max(WALK_TILES_PER_MS, length / LONGEST_WALK_MS);
  let t = startAt;
  return route.map((point, index) => {
    if (index > 0) {
      t += Math.hypot(point.x - route[index - 1]!.x, point.y - route[index - 1]!.y) / speed;
    }
    return { x: point.x, y: point.y, z: 0, t };
  });
}

function routeBetween(from: Slot, to: Slot): WorldPoint[] {
  return [from.at, ...from.approach.toReversed(), ...to.approach, to.at];
}

type SeatedStation = Exclude<FloorStation, "friction">;

export interface Placement {
  readonly station: SeatedStation;
  /** Seat index at the station, or null past its capacity (counted, not drawn). */
  readonly slot: number | null;
  readonly item: FloorItem;
}

export type Placements = ReadonlyMap<string, Placement>;

const SEATED_STATIONS = [
  "queued",
  "working",
  "reviewing",
  "needsYou",
  "idle",
  "shipping",
] as const satisfies readonly SeatedStation[];

/**
 * Seats every item. An item keeps its seat while it stays at a station and newcomers take the
 * first free seats, so a robot never hops desks because another one left. Queued envelopes stack
 * in list order instead.
 */
export function assignSeats(previous: Placements, state: FloorState): Placements {
  const placed = new Map<string, Placement>();
  for (const station of SEATED_STATIONS) {
    const capacity = STATION_CAPACITY[station];
    const items = state[station];
    if (station === "queued") {
      items.forEach((item, index) =>
        placed.set(item.id, { station, slot: index < capacity ? index : null, item }),
      );
      continue;
    }
    const taken = new Set<number>();
    const newcomers: FloorItem[] = [];
    for (const item of items) {
      const before = previous.get(item.id);
      if (before?.station === station && before.slot !== null && !taken.has(before.slot)) {
        taken.add(before.slot);
        placed.set(item.id, { station, slot: before.slot, item });
      } else {
        newcomers.push(item);
      }
    }
    let free = 0;
    for (const item of newcomers) {
      while (taken.has(free)) free++;
      const slot = free < capacity ? free : null;
      if (slot !== null) taken.add(slot);
      placed.set(item.id, { station, slot, item });
    }
  }
  return placed;
}

/** The item in each seat of a station, indexed by seat. */
export function seatsAt(placements: Placements, station: SeatedStation): (FloorItem | undefined)[] {
  const seats: (FloorItem | undefined)[] = Array.from({ length: STATION_CAPACITY[station] });
  for (const placement of placements.values()) {
    if (placement.station === station && placement.slot !== null) {
      seats[placement.slot] = placement.item;
    }
  }
  return seats;
}

function slotOf({ station, slot }: Placement): Slot | null {
  if (station === "queued") return SLOTS.queued[0]!;
  return slot === null ? null : (SLOTS[station][slot] ?? null);
}

function tossKeyframes(startAt: number): Keyframe[] {
  const hand = { x: TOSS_SPOT.x + 0.2, y: TOSS_SPOT.y, z: 0.95 };
  const bin = {
    x: TRASH_CAN.x + TRASH_CAN.size / 2,
    y: TRASH_CAN.y + TRASH_CAN.size / 2,
    z: 0.75,
  };
  const steps = 8;
  return Array.from({ length: steps + 1 }, (_, step) => {
    const f = step / steps;
    return {
      x: hand.x + (bin.x - hand.x) * f,
      y: hand.y + (bin.y - hand.y) * f,
      z: hand.z + (bin.z - hand.z) * f + 1.1 * 4 * f * (1 - f),
      t: startAt + TOSS_MS * f,
    };
  });
}

/** The manager walks from the office to the trash can, tosses each new report in, and walks back. */
function managerTrip(newReports: readonly FloorItem[]): Traveller[] {
  const out = walk(
    [
      MANAGER_SEAT,
      { x: MANAGER_DOOR_X, y: MANAGER_SEAT.y },
      { x: MANAGER_DOOR_X, y: CORRIDOR_Y },
      TOSS_SPOT,
    ],
    0,
  );
  const arrive = out.at(-1)!.t;
  const tosses = newReports.slice(0, MAX_TOSSES).map((report, index) => ({
    id: `floor:toss:${report.id}`,
    kind: "ball" as const,
    item: report,
    to: null,
    keyframes: tossKeyframes(arrive + 150 + index * TOSS_GAP_MS),
  }));
  const leave = arrive + 150 + tosses.length * TOSS_GAP_MS + TOSS_MS;
  const back = walk(
    [
      TOSS_SPOT,
      { x: MANAGER_DOOR_X, y: CORRIDOR_Y },
      { x: MANAGER_DOOR_X, y: MANAGER_SEAT.y },
      MANAGER_SEAT,
    ],
    leave,
  );
  return [
    { id: MANAGER_TRAVELLER_ID, kind: "manager", to: null, keyframes: [...out, ...back] },
    ...tosses,
  ];
}

/**
 * The walks between two seatings. An item that changed station walks from its old seat to its
 * new one, and new friction reports send the manager to the trash can. Walks in `inFlight` go on
 * unless their item moved again or left the floor.
 */
export function planTravel(
  before: Placements,
  after: Placements,
  previousReports: readonly FloorItem[],
  nextReports: readonly FloorItem[],
  inFlight: readonly Traveller[],
): Traveller[] {
  const planned = new Map<string, Traveller>();
  for (const traveller of inFlight) {
    if (traveller.to === null || after.get(traveller.id)?.station === traveller.to) {
      planned.set(traveller.id, traveller);
    }
  }

  let stagger = 0;
  for (const [id, placement] of after) {
    const origin = before.get(id);
    if (!origin || origin.station === placement.station) continue;
    const to = slotOf(placement);
    if (!to) {
      planned.delete(id);
      continue;
    }
    const from = slotOf(origin) ?? SLOTS[origin.station].at(-1)!;
    planned.set(id, {
      id,
      kind: "robot",
      item: placement.item,
      to: placement.station,
      keyframes: walk(routeBetween(from, to), stagger),
    });
    stagger += 140;
  }

  const knownReports = new Set(previousReports.map((report) => report.id));
  const newReports = nextReports.filter((report) => !knownReports.has(report.id));
  if (newReports.length > 0 && !planned.has(MANAGER_TRAVELLER_ID)) {
    for (const traveller of managerTrip(newReports)) planned.set(traveller.id, traveller);
  }

  return [...planned.values()];
}
