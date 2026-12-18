import { points, project } from "./floorLayout";
import { modelFamily, type ModelFamily } from "@t3tools/contracts";
import type { FloorItem } from "./floorState";

const mix = (base: string, other: string, percent: number) =>
  `color-mix(in oklab, ${base}, ${other} ${percent}%)`;

const BACKGROUND = "var(--color-background)";
const CARD = "var(--color-card)";
const PRIMARY = "var(--color-primary)";
// A fixed mid gray keeps the floor and walls apart from the page in light and dark themes alike.
const NEUTRAL = "#8b919b";

// Mixed from the theme's own colors, so the office follows light, dark and custom themes.
export const MATERIAL = {
  floor: mix(BACKGROUND, NEUTRAL, 18),
  floorLine: mix(BACKGROUND, NEUTRAL, 30),
  wall: mix(CARD, NEUTRAL, 30),
  rug: mix(BACKGROUND, "#9a7650", 24),
  meetingCarpet: mix(BACKGROUND, PRIMARY, 14),
  concrete: mix(BACKGROUND, NEUTRAL, 32),
  tile: mix(BACKGROUND, "#4f9d8a", 20),
  wood: mix(CARD, "#a8794a", 64),
  metal: mix(CARD, "#7f8a99", 58),
  appliance: mix(CARD, "#c9ced6", 62),
  paper: mix("#f6f3ea", BACKGROUND, 8),
  cardboard: mix("#c3925a", CARD, 18),
  screen: "#2a323e",
  sky: mix("#a9d3f5", BACKGROUND, 25),
  glass: mix(PRIMARY, BACKGROUND, 70),
  leaf: mix("#4c9a62", CARD, 10),
  hazard: "#e3b341",
  alarm: "#e5484d",
  robot: mix("#e3e7ee", BACKGROUND, 12),
  robotLine: mix("#5d6675", BACKGROUND, 15),
  shadow: "rgb(0 0 0 / 0.16)",
} as const;

const FAMILY_ACCENT: Record<ModelFamily, string> = {
  claude: "#e07a4f",
  gpt: "#18a37a",
  gemini: "#3d7fe8",
  deepseek: "#7c5ce6",
  other: "#8a94a3",
};

export const shade = (fill: string, step: 1 | 2 | 3) =>
  mix(fill, "black", step === 1 ? 10 : step === 2 ? 22 : 38);

interface BoxProps {
  readonly x: number;
  readonly y: number;
  readonly z?: number;
  readonly w: number;
  readonly d: number;
  readonly h: number;
  readonly fill: string;
}

/** An axis-aligned block; only the three faces the viewer can see are drawn. */
export function Box({ x, y, z = 0, w, d, h, fill }: BoxProps) {
  const edge = shade(fill, 3);
  return (
    <g stroke={edge} strokeWidth={0.4} strokeLinejoin="round">
      <polygon
        points={points([x, y + d, z], [x + w, y + d, z], [x + w, y + d, z + h], [x, y + d, z + h])}
        fill={shade(fill, 1)}
      />
      <polygon
        points={points([x + w, y, z], [x + w, y + d, z], [x + w, y + d, z + h], [x + w, y, z + h])}
        fill={shade(fill, 2)}
      />
      <polygon
        points={points([x, y, z + h], [x + w, y, z + h], [x + w, y + d, z + h], [x, y + d, z + h])}
        fill={fill}
      />
    </g>
  );
}

/** A flat rectangle on the floor. */
export function FloorPatch({ x, y, w, d, fill }: Pick<BoxProps, "x" | "y" | "w" | "d" | "fill">) {
  return (
    <polygon
      points={points([x, y, 0], [x + w, y, 0], [x + w, y + d, 0], [x, y + d, 0])}
      fill={fill}
    />
  );
}

/** A rectangle drawn on the back wall that runs along x (y = 0). */
export function BackWallPanel({
  x,
  w,
  z,
  h,
  fill,
  stroke,
}: {
  readonly x: number;
  readonly w: number;
  readonly z: number;
  readonly h: number;
  readonly fill: string;
  readonly stroke?: string;
}) {
  return (
    <polygon
      points={points([x, 0, z], [x + w, 0, z], [x + w, 0, z + h], [x, 0, z + h])}
      fill={fill}
      stroke={stroke ?? shade(fill, 3)}
      strokeWidth={0.5}
    />
  );
}

/** A rectangle drawn on the back wall that runs along y (x = 0). */
export function SideWallPanel({
  y,
  d,
  z,
  h,
  fill,
}: {
  readonly y: number;
  readonly d: number;
  readonly z: number;
  readonly h: number;
  readonly fill: string;
}) {
  return (
    <polygon
      points={points([0, y, z], [0, y + d, z], [0, y + d, z + h], [0, y, z + h])}
      fill={fill}
      stroke={shade(fill, 3)}
      strokeWidth={0.5}
    />
  );
}

/** A see-through partition along x (`along="x"`) or y, `h` tiles tall. */
export function Glass({
  along,
  at,
  from,
  to,
  h,
}: {
  readonly along: "x" | "y";
  readonly at: number;
  readonly from: number;
  readonly to: number;
  readonly h: number;
}) {
  const corner = (run: number, z: number): readonly [number, number, number] =>
    along === "x" ? [run, at, z] : [at, run, z];
  return (
    <g pointerEvents="none">
      <polygon
        points={points(corner(from, 0), corner(to, 0), corner(to, h), corner(from, h))}
        fill={MATERIAL.glass}
        fillOpacity={0.2}
        stroke={shade(MATERIAL.metal, 1)}
        strokeWidth={0.7}
      />
      <polyline
        points={points(corner(from, h), corner(to, h))}
        stroke={shade(MATERIAL.metal, 2)}
        strokeWidth={1.4}
        fill="none"
      />
    </g>
  );
}

/** Leaves on a pot, in screen space at the pot's top. */
export function Plant({ x, y }: { readonly x: number; readonly y: number }) {
  const [sx, sy] = project(x + 0.22, y + 0.22, 0.5);
  return (
    <g>
      <Box x={x} y={y} w={0.45} d={0.45} h={0.5} fill={MATERIAL.cardboard} />
      <circle cx={sx - 4} cy={sy - 6} r={5} fill={MATERIAL.leaf} />
      <circle cx={sx + 4} cy={sy - 7} r={5} fill={shade(MATERIAL.leaf, 1)} />
      <circle cx={sx} cy={sy - 12} r={5.5} fill={MATERIAL.leaf} />
    </g>
  );
}

export function PaperBall({ cx, cy }: { readonly cx: number; readonly cy: number }) {
  return (
    <circle
      cx={cx}
      cy={cy}
      r={2.3}
      fill={MATERIAL.paper}
      stroke={MATERIAL.robotLine}
      strokeWidth={0.5}
    />
  );
}

export function itemLabel(item: FloorItem | undefined): string | null {
  if (!item) return null;
  return item.model ? `${item.title} · ${item.model}` : item.title;
}

interface RobotSpriteProps {
  readonly model?: string | undefined;
  /** `back` is a robot facing away from the viewer, toward a table. */
  readonly facing?: "front" | "back" | undefined;
  readonly manager?: boolean | undefined;
}

/** A small robot drawn around its feet at the origin, facing right. */
export function RobotSprite({ model, facing = "front", manager = false }: RobotSpriteProps) {
  const accent = manager ? MATERIAL.alarm : FAMILY_ACCENT[modelFamily(model ?? "")];
  return (
    <g stroke={MATERIAL.robotLine} strokeWidth={0.6} strokeLinejoin="round">
      <ellipse cx={0} cy={0} rx={6.5} ry={3} fill={MATERIAL.shadow} stroke="none" />
      <rect x={-4.5} y={-4.5} width={3} height={4.5} rx={1} fill={MATERIAL.robotLine} />
      <rect x={1.5} y={-4.5} width={3} height={4.5} rx={1} fill={MATERIAL.robotLine} />
      <rect x={-6} y={-13.5} width={12} height={10} rx={3} fill={MATERIAL.robot} />
      {facing === "front" ? (
        <rect x={-2.5} y={-11.5} width={5} height={3} rx={1} fill={accent} stroke="none" />
      ) : null}
      {manager ? (
        <polygon points="0,-13 -1.6,-11.4 0,-6.2 1.6,-11.4" fill={MATERIAL.alarm} stroke="none" />
      ) : null}
      <rect x={-6.5} y={-23} width={13} height={9} rx={3.5} fill={MATERIAL.robot} />
      {facing === "front" ? (
        <>
          <rect x={-4} y={-21} width={9} height={5} rx={2} fill={MATERIAL.screen} stroke="none" />
          <circle cx={-0.9} cy={-18.5} r={1.1} fill={accent} stroke="none" />
          <circle cx={2.7} cy={-18.5} r={1.1} fill={accent} stroke="none" />
        </>
      ) : (
        <rect x={-3} y={-21} width={6} height={4} rx={1} fill={shade(MATERIAL.robot, 1)} />
      )}
      <line x1={0} y1={-23} x2={0} y2={-26.5} />
      <circle cx={0} cy={-27.5} r={1.6} fill={accent} />
    </g>
  );
}

/** A robot standing at a floor point, with the item's title as its hover label. */
export function Robot({
  at,
  item,
  facing,
  manager,
}: {
  readonly at: { readonly x: number; readonly y: number };
  readonly item?: FloorItem | undefined;
  readonly facing?: "front" | "back" | undefined;
  readonly manager?: boolean | undefined;
}) {
  const [sx, sy] = project(at.x, at.y);
  const label = itemLabel(item);
  return (
    <g transform={`translate(${sx} ${sy})`} data-floor-robot={item?.id}>
      {label ? <title>{label}</title> : null}
      <RobotSprite model={item?.model} facing={facing} manager={manager} />
    </g>
  );
}
