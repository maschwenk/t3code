/**
 * One task, worker or complaint on the factory floor. `id` must stay the same while the item
 * changes station: a robot walks from its old station to its new one when its id moves.
 */
export interface FloorItem {
  readonly id: string;
  readonly title: string;
  /** Model id of the thread doing the work (`claude-opus-5-5`); it colors the robot. */
  readonly model?: string | undefined;
}

/** What the floor shows. Each list is one station; an id belongs to at most one list. */
export interface FloorState {
  readonly queued: readonly FloorItem[];
  readonly working: readonly FloorItem[];
  readonly reviewing: readonly FloorItem[];
  readonly needsYou: readonly FloorItem[];
  /** Recent friction reports; a new id gets tossed in the trash can. */
  readonly friction: readonly FloorItem[];
  readonly idle: readonly FloorItem[];
  /** Merged, or merged and being proved. */
  readonly shipping: readonly FloorItem[];
}

export type FloorStation = keyof FloorState;

/** The order station chips take keyboard focus: what needs you, then the task pipeline. */
export const FLOOR_STATIONS = [
  "needsYou",
  "queued",
  "working",
  "reviewing",
  "shipping",
  "idle",
  "friction",
] as const satisfies readonly FloorStation[];

export const EMPTY_FLOOR_STATE: FloorState = {
  queued: [],
  working: [],
  reviewing: [],
  needsYou: [],
  friction: [],
  idle: [],
  shipping: [],
};

export type ModelFamily = "claude" | "gemini" | "gpt" | "deepseek" | "other";

export function modelFamily(model: string | undefined): ModelFamily {
  const id = model?.toLowerCase() ?? "";
  if (id.startsWith("claude")) return "claude";
  if (id.startsWith("gemini")) return "gemini";
  if (id.startsWith("gpt")) return "gpt";
  if (id.startsWith("deepseek")) return "deepseek";
  return "other";
}

export function sameItem(a: FloorItem, b: FloorItem): boolean {
  return a === b || (a.id === b.id && a.title === b.title && a.model === b.model);
}

/** True when two states list the same items, so a parent re-render with fresh objects is a no-op. */
export function sameFloorState(a: FloorState, b: FloorState): boolean {
  if (a === b) return true;
  return FLOOR_STATIONS.every((station) => {
    const left = a[station];
    const right = b[station];
    return (
      left.length === right.length && left.every((item, index) => sameItem(item, right[index]!))
    );
  });
}
