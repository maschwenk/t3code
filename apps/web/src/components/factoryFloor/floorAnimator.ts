import { project, redirectWalk, type Keyframe, type Traveller } from "./floorLayout";

const FRAME_MS = 1000 / 30;

/** The part of a sprite's element the animator writes to. */
export type FloorSprite = Pick<Element, "setAttribute">;

interface Track {
  readonly traveller: Traveller;
  readonly keyframes: readonly Keyframe[];
  readonly start: number;
  pose: Keyframe;
  /** Which way the sprite faces on screen: 1 right, -1 left. Kept while it stands still. */
  facing: number;
}

function sample(keyframes: readonly Keyframe[], t: number): { pose: Keyframe; heading: number } {
  const last = keyframes.at(-1)!;
  if (t <= keyframes[0]!.t) return { pose: keyframes[0]!, heading: 0 };
  if (t >= last.t) return { pose: last, heading: 0 };
  const index = keyframes.findIndex((frame) => frame.t > t);
  const from = keyframes[index - 1]!;
  const to = keyframes[index]!;
  const f = (t - from.t) / (to.t - from.t);
  const pose = {
    x: from.x + (to.x - from.x) * f,
    y: from.y + (to.y - from.y) * f,
    z: from.z + (to.z - from.z) * f,
    t,
  };
  // Screen x grows with x - y, so this is the walking direction as the viewer sees it.
  return { pose, heading: Math.sign(to.x - from.x - (to.y - from.y)) };
}

/**
 * Moves the floor's walking sprites. It runs frames only while a walk is under way, about 30 a
 * second, and writes each sprite's transform directly so React renders once per walk, not per
 * frame. A walk's clock keeps running while the page is hidden, so a hidden walk ends on the next
 * frame after the page shows again.
 */
export class FloorAnimator {
  readonly #tracks = new Map<string, Track>();
  readonly #sprites = new Map<string, FloorSprite>();
  readonly #onSettled: (ids: readonly string[]) => void;
  #frame = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(onSettled: (ids: readonly string[]) => void) {
    this.#onSettled = onSettled;
  }

  register(id: string, sprite: FloorSprite | null): void {
    if (sprite) this.#sprites.set(id, sprite);
    else this.#sprites.delete(id);
  }

  /** Starts the walks in `travellers` that are new, and drops the ones no longer listed. */
  sync(travellers: readonly Traveller[]): void {
    const now = performance.now();
    const listed = new Set<string>();
    for (const traveller of travellers) {
      listed.add(traveller.id);
      const running = this.#tracks.get(traveller.id);
      if (running?.traveller === traveller) continue;
      const keyframes =
        running && traveller.destination
          ? redirectWalk(
              running.keyframes,
              now - running.start,
              running.pose,
              traveller.destination,
            )
          : traveller.keyframes;
      const track = {
        traveller,
        keyframes,
        start: now,
        pose: keyframes[0]!,
        facing: running?.facing ?? 1,
      };
      this.#tracks.set(traveller.id, track);
      this.#draw(track, now);
    }
    for (const id of this.#tracks.keys()) {
      if (!listed.has(id)) this.#tracks.delete(id);
    }
    if (this.#tracks.size === 0) this.#stop();
    else this.#schedule(0);
  }

  dispose(): void {
    this.#stop();
    this.#tracks.clear();
  }

  #stop(): void {
    if (this.#frame !== 0) cancelAnimationFrame(this.#frame);
    clearTimeout(this.#timer);
    this.#frame = 0;
    this.#timer = undefined;
  }

  #schedule(delay: number): void {
    if (this.#frame !== 0 || this.#timer !== undefined) return;
    if (delay <= 0) {
      this.#frame = requestAnimationFrame(this.#tick);
      return;
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#frame = requestAnimationFrame(this.#tick);
    }, delay);
  }

  #draw(track: Track, now: number): boolean {
    // A frame timestamp can be a little older than the moment the walk was planned.
    const t = Math.max(0, now - track.start);
    const { pose, heading } = sample(track.keyframes, t);
    track.pose = pose;
    if (heading !== 0) track.facing = heading;
    const sprite = this.#sprites.get(track.traveller.id);
    if (sprite) {
      const hop = track.traveller.kind !== "ball" && heading !== 0;
      const [sx, sy] = project(
        pose.x,
        pose.y,
        pose.z + (hop ? Math.abs(Math.sin(t / 95)) * 0.07 : 0),
      );
      sprite.setAttribute(
        "transform",
        `translate(${sx.toFixed(2)} ${sy.toFixed(2)})${track.facing < 0 ? " scale(-1 1)" : ""}`,
      );
      sprite.setAttribute("visibility", t < track.keyframes[0]!.t ? "hidden" : "visible");
    }
    return t >= track.keyframes.at(-1)!.t;
  }

  readonly #tick = (now: number): void => {
    this.#frame = 0;
    if (this.#tracks.size === 0) return;
    const settled: string[] = [];
    for (const [id, track] of this.#tracks) {
      if (this.#draw(track, now)) settled.push(id);
    }
    for (const id of settled) this.#tracks.delete(id);
    if (settled.length > 0) this.#onSettled(settled);
    // Asking for the very next frame would draw at the display's rate, 120 times a second on
    // many screens; waiting most of a frame first holds the loop near 30.
    if (this.#tracks.size > 0) this.#schedule(FRAME_MS - 8);
  };
}
