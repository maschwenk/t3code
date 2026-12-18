import { useGT } from "gt-react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";

import { Badge } from "../ui/badge";
import {
  BackWallPanel,
  Box,
  FloorPatch,
  Glass,
  MATERIAL,
  PaperBall,
  Plant,
  Robot,
  RobotSprite,
  SideWallPanel,
  itemLabel,
  shade,
} from "./floorArt";
import { FloorAnimator } from "./floorAnimator";
import {
  CHIP_ANCHORS,
  COFFEE_TABLE,
  CONFERENCE_TABLE,
  DESK_SIZE,
  DESKS,
  FLOOR_DEPTH,
  FLOOR_WIDTH,
  MAIL_CART,
  MANAGER_SEAT,
  PALLET_SIZE,
  PALLETS,
  STATION_CAPACITY,
  TRASH_CAN,
  NO_MOTION,
  VIEW_BOX,
  WALL_HEIGHT,
  assignSeats,
  planTravel,
  points,
  project,
  seatsAt,
  settleTravel,
  slotPoint,
  type Motion,
} from "./floorLayout";
import {
  FLOOR_STATIONS,
  sameFloorState,
  type FloorItem,
  type FloorState,
  type FloorStation,
} from "./floorState";

export interface FactoryFloorProps {
  readonly state: FloorState;
  /** The manager's office: the items only you can settle. */
  readonly onOpenNeedsYou?: () => void;
  readonly onSelectStation?: (station: Exclude<FloorStation, "needsYou">) => void;
  readonly className?: string;
}

const VIEW_BOX_ATTRIBUTE = `${VIEW_BOX.x} ${VIEW_BOX.y} ${VIEW_BOX.width} ${VIEW_BOX.height}`;

const CHIP_POSITION = Object.fromEntries(
  FLOOR_STATIONS.map((station) => {
    const [sx, sy] = project(...CHIP_ANCHORS[station]);
    return [
      station,
      {
        left: `${(((sx - VIEW_BOX.x) / VIEW_BOX.width) * 100).toFixed(2)}%`,
        top: `${(((sy - VIEW_BOX.y) / VIEW_BOX.height) * 100).toFixed(2)}%`,
      },
    ];
  }),
) as Record<FloorStation, { left: string; top: string }>;

function useOnScreen(element: Element | null): boolean {
  const [onScreen, setOnScreen] = useState(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps an IntersectionObserver on the floor while it is mounted
  useEffect(() => {
    if (!element) return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (entry) setOnScreen(entry.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return onScreen;
}

/** False while the page's tab or window is hidden or minimized. */
function usePageVisible(view: Document | undefined): boolean {
  return useSyncExternalStore(
    (onChange) => {
      view?.addEventListener("visibilitychange", onChange);
      return () => view?.removeEventListener("visibilitychange", onChange);
    },
    () => view?.visibilityState !== "hidden",
  );
}

export default function FactoryFloor({
  state,
  onOpenNeedsYou,
  onSelectStation,
  className,
}: FactoryFloorProps) {
  const gt = useGT();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const onScreen = useOnScreen(container);
  const pageVisible = usePageVisible(container?.ownerDocument);
  const animate = onScreen && pageVisible && !reducedMotion;

  const [shown, setShown] = useState(state);
  const [seats, setSeats] = useState(() => assignSeats(new Map(), state));
  const [motion, setMotion] = useState<Motion>(NO_MOTION);
  if (shown !== state && !sameFloorState(shown, state)) {
    const nextSeats = assignSeats(seats, state);
    const nextMotion = animate
      ? planTravel(seats, nextSeats, shown.friction, state.friction, motion)
      : NO_MOTION;
    setShown(state);
    if (nextSeats !== seats) setSeats(nextSeats);
    if (nextMotion !== motion) setMotion(nextMotion);
  } else if (!animate && motion !== NO_MOTION) {
    setMotion(NO_MOTION);
  }
  const { travellers, tossQueue } = motion;

  const [animator] = useState(
    () => new FloorAnimator((settled) => setMotion((current) => settleTravel(current, settled))),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the frame loop on the sprites this commit drew, before paint
  useLayoutEffect(() => animator.sync(travellers), [animator, travellers]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending animation frame on unmount
  useEffect(() => () => animator.dispose(), [animator]);

  const walking = new Set(travellers.flatMap((traveller) => (traveller.to ? [traveller.id] : [])));
  const managerAway = travellers.some((traveller) => traveller.kind === "manager");
  // Reports still in the air, or waiting for the manager's next trip, are not in the can yet.
  const untossed = new Set([
    ...tossQueue.map((report) => report.id),
    ...travellers.flatMap((traveller) =>
      traveller.kind === "ball" && traveller.item ? [traveller.item.id] : [],
    ),
  ]);

  const labels: Record<FloorStation, string> = {
    queued: gt({ context: "factory floor station: tasks waiting for a worker" })`Queued`,
    working: gt({ context: "factory floor station: workers busy on tasks" })`Working`,
    reviewing: gt({ context: "factory floor station: finished tasks being checked" })`In review`,
    needsYou: gt`Needs you`,
    friction: gt({
      context: "factory floor station: reports of what slowed agents down",
    })`Complaints`,
    idle: gt({ context: "factory floor station: workers with nothing to do" })`Idle`,
    shipping: gt({ context: "factory floor station: merged work being proved" })`Shipping`,
  };

  return (
    <div
      ref={setContainer}
      role="group"
      aria-label={gt`Factory floor`}
      className={cn("relative aspect-[576/352] w-full select-none", className)}
    >
      <svg viewBox={VIEW_BOX_ATTRIBUTE} aria-hidden className="absolute inset-0 size-full">
        <Backdrop />
        <ManagerOffice needsYou={shown.needsYou.length} managerHome={!managerAway} />
        <ShippingDock seats={seatsAt(seats, "shipping")} walking={walking} />
        <ConferenceRoom seats={seatsAt(seats, "reviewing")} walking={walking} />
        <SeatedRobots station="needsYou" seats={seatsAt(seats, "needsYou")} walking={walking} />
        <TrashCan reports={shown.friction} untossed={untossed} />
        <Desks seats={seatsAt(seats, "working")} walking={walking} />
        <MailCart items={shown.queued} walking={walking} />
        <Copier />
        <BreakRoom seats={seatsAt(seats, "idle")} walking={walking} />
      </svg>
      <svg
        viewBox={VIEW_BOX_ATTRIBUTE}
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-0 size-full",
          travellers.length > 0 && "will-change-transform",
        )}
      >
        {travellers.map((traveller) => (
          <g
            key={traveller.id}
            data-floor-traveller={traveller.id}
            ref={(element) => animator.register(traveller.id, element)}
          >
            {traveller.kind === "ball" ? (
              <PaperBall cx={0} cy={0} />
            ) : (
              <RobotSprite model={traveller.item?.model} manager={traveller.kind === "manager"} />
            )}
          </g>
        ))}
      </svg>
      <div className="pointer-events-none absolute inset-0">
        {FLOOR_STATIONS.map((station) => {
          const items = shown[station];
          const titles = items
            .slice(0, 8)
            .map((item) => item.title)
            .join("\n");
          return (
            <div
              key={station}
              className="pointer-events-auto absolute -translate-x-1/2 -translate-y-full rounded-sm bg-background shadow-xs"
              style={CHIP_POSITION[station]}
            >
              <Badge
                render={<button type="button" />}
                variant="outline"
                size="lg"
                data-floor-station={station}
                title={titles || undefined}
                onClick={() =>
                  station === "needsYou" ? onOpenNeedsYou?.() : onSelectStation?.(station)
                }
              >
                {labels[station]}{" "}
                <Badge
                  size="sm"
                  variant={station === "needsYou" && items.length > 0 ? "destructive" : "secondary"}
                >
                  {items.length}
                </Badge>
              </Badge>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Backdrop() {
  const grid: string[] = [];
  for (let x = 2; x < FLOOR_WIDTH; x += 2) {
    grid.push(`M${project(x, 0).join(",")}L${project(x, FLOOR_DEPTH).join(",")}`);
  }
  for (let y = 2; y < FLOOR_DEPTH; y += 2) {
    grid.push(`M${project(0, y).join(",")}L${project(FLOOR_WIDTH, y).join(",")}`);
  }
  const stripes: string[] = [];
  for (let x = 8; x < 14; x += 0.6) {
    stripes.push(
      `M${points([x, 4.45, 0], [x + 0.3, 4.45, 0], [x + 0.6, 4.75, 0], [x + 0.3, 4.75, 0])}Z`,
    );
  }
  const slats: string[] = [];
  for (let z = 0.3; z < 2.3; z += 0.3) {
    slats.push(`M${points([9.2, 0, z], [13.6, 0, z])}`);
  }
  const clock = Array.from({ length: 16 }, (_, step) => {
    const angle = (step / 16) * Math.PI * 2;
    return [7.1 + Math.cos(angle) * 0.38, 0, 2.2 + Math.sin(angle) * 0.38] as const;
  });
  return (
    <g>
      <Box x={0} y={0} z={-0.35} w={FLOOR_WIDTH} d={FLOOR_DEPTH} h={0.35} fill={MATERIAL.floor} />
      <path d={grid.join("")} stroke={MATERIAL.floorLine} strokeWidth={0.6} fill="none" />
      <FloorPatch x={0} y={0} w={6} d={5} fill={MATERIAL.rug} />
      <FloorPatch x={15} y={0} w={7} d={5} fill={MATERIAL.meetingCarpet} />
      <FloorPatch x={8} y={0} w={6} d={4.8} fill={MATERIAL.concrete} />
      <FloorPatch x={8} y={4.45} w={6} d={0.3} fill={shade(MATERIAL.concrete, 3)} />
      <path d={stripes.join("")} fill={MATERIAL.hazard} />
      <FloorPatch x={16.2} y={6.9} w={5.8} d={5.6} fill={MATERIAL.tile} />
      <Box x={-0.3} y={0} w={0.3} d={FLOOR_DEPTH} h={WALL_HEIGHT} fill={MATERIAL.wall} />
      <Box x={-0.3} y={-0.3} w={FLOOR_WIDTH + 0.3} d={0.3} h={WALL_HEIGHT} fill={MATERIAL.wall} />
      <SideWallPanel y={7} d={2.4} z={1} h={1.5} fill={MATERIAL.sky} />
      <SideWallPanel y={10.4} d={2.4} z={1} h={1.5} fill={MATERIAL.sky} />
      <BackWallPanel x={1} w={3} z={1.1} h={1.4} fill={MATERIAL.sky} />
      <BackWallPanel x={9.2} w={4.4} z={0} h={2.3} fill={MATERIAL.metal} />
      <path d={slats.join("")} stroke={shade(MATERIAL.metal, 2)} strokeWidth={0.6} />
      <BackWallPanel x={16.2} w={3.6} z={1} h={1.3} fill={MATERIAL.paper} />
      <polyline
        points={points([16.5, 0, 1.2], [17.3, 0, 1.5], [18.1, 0, 1.4], [19.4, 0, 2])}
        stroke="var(--color-primary)"
        strokeWidth={1}
        fill="none"
      />
      <polyline
        points={points([16.5, 0, 2.1], [17.9, 0, 2.1])}
        stroke={MATERIAL.robotLine}
        strokeWidth={0.8}
      />
      <polygon
        points={points(...clock)}
        fill={MATERIAL.paper}
        stroke={MATERIAL.robotLine}
        strokeWidth={0.6}
      />
      <polyline
        points={points([7.1, 0, 2.45], [7.1, 0, 2.2], [7.3, 0, 2.2])}
        stroke={MATERIAL.robotLine}
        strokeWidth={0.7}
        fill="none"
      />
      <Plant x={14.3} y={0.3} />
      <Plant x={0.3} y={11.7} />
      <Plant x={21.35} y={11.8} />
    </g>
  );
}

function ManagerOffice({ needsYou, managerHome }: { needsYou: number; managerHome: boolean }) {
  const [lightX, lightY] = project(4.8, 5, 1.95);
  return (
    <g>
      <Box x={0.3} y={0.25} w={0.7} d={0.6} h={1.4} fill={MATERIAL.metal} />
      <Plant x={5.2} y={0.35} />
      {managerHome ? <Robot at={MANAGER_SEAT} manager /> : null}
      <Box x={1.6} y={2.45} w={2} d={0.9} h={0.75} fill={MATERIAL.wood} />
      <Box x={1.75} y={2.6} z={0.75} w={0.6} d={0.1} h={0.5} fill={MATERIAL.screen} />
      <Box x={3.2} y={2.8} z={0.75} w={0.18} d={0.18} h={0.2} fill={MATERIAL.paper} />
      <Glass along="x" at={5} from={0} to={4.3} h={1.7} />
      <Glass along="x" at={5} from={5.3} to={6} h={1.7} />
      <Box x={4.3} y={4.95} z={1.55} w={1} d={0.1} h={0.15} fill={MATERIAL.metal} />
      <Glass along="y" at={6} from={0} to={5} h={1.7} />
      <polygon
        points={points([3.7, 5, 1.05], [4.2, 5, 1.05], [4.2, 5, 1.4], [3.7, 5, 1.4])}
        fill={MATERIAL.paper}
        stroke={MATERIAL.robotLine}
        strokeWidth={0.5}
      />
      <circle
        cx={lightX}
        cy={lightY}
        r={2.6}
        fill={needsYou > 0 ? MATERIAL.alarm : MATERIAL.metal}
        stroke={MATERIAL.robotLine}
        strokeWidth={0.5}
      />
    </g>
  );
}

interface StationProps {
  /** The item in each seat, indexed by seat. */
  readonly seats: readonly (FloorItem | undefined)[];
  readonly walking: ReadonlySet<string>;
}

function SeatedRobots({
  station,
  seats,
  walking,
  from = 0,
  to,
  facing,
}: StationProps & {
  station: "reviewing" | "needsYou" | "idle";
  from?: number;
  to?: number | undefined;
  facing?: "back" | undefined;
}) {
  return (
    <g>
      {seats
        .slice(from, to)
        .map((item, offset) =>
          !item || walking.has(item.id) ? null : (
            <Robot
              key={item.id}
              at={slotPoint(station, from + offset)}
              item={item}
              facing={facing}
            />
          ),
        )}
    </g>
  );
}

function ShippingDock({ seats, walking }: StationProps) {
  return (
    <g>
      {PALLETS.map((pallet, index) => {
        const item = seats[index];
        const label = itemLabel(item);
        return (
          <g key={`${pallet.x}:${pallet.y}`}>
            <Box
              x={pallet.x}
              y={pallet.y}
              w={PALLET_SIZE}
              d={PALLET_SIZE}
              h={0.15}
              fill={MATERIAL.wood}
            />
            {item && !walking.has(item.id) ? (
              <g data-floor-parcel={item.id}>
                {label ? <title>{label}</title> : null}
                <Box
                  x={pallet.x + 0.17}
                  y={pallet.y + 0.17}
                  z={0.15}
                  w={0.76}
                  d={0.76}
                  h={0.7}
                  fill={MATERIAL.cardboard}
                />
                <polyline
                  points={points(
                    [pallet.x + 0.55, pallet.y + 0.17, 0.85],
                    [pallet.x + 0.55, pallet.y + 0.93, 0.85],
                  )}
                  stroke={shade(MATERIAL.cardboard, 2)}
                  strokeWidth={1.2}
                />
              </g>
            ) : null}
          </g>
        );
      })}
    </g>
  );
}

function ConferenceRoom({ seats, walking }: StationProps) {
  const table = CONFERENCE_TABLE;
  return (
    <g>
      <Glass along="y" at={15} from={0} to={5} h={1.7} />
      <SeatedRobots station="reviewing" seats={seats} walking={walking} to={3} />
      <Box x={table.x} y={table.y} w={table.w} d={table.d} h={0.7} fill={MATERIAL.wood} />
      <Box
        x={table.x + 0.4}
        y={table.y + 0.3}
        z={0.7}
        w={0.5}
        d={0.4}
        h={0.03}
        fill={MATERIAL.paper}
      />
      <Box
        x={table.x + 2.2}
        y={table.y + 0.25}
        z={0.7}
        w={0.6}
        d={0.45}
        h={0.05}
        fill={MATERIAL.screen}
      />
      <SeatedRobots station="reviewing" seats={seats} walking={walking} from={3} facing="back" />
      <Glass along="x" at={5} from={15} to={15.35} h={1.7} />
      <Glass along="x" at={5} from={16.35} to={FLOOR_WIDTH} h={1.7} />
    </g>
  );
}

function TrashCan({
  reports,
  untossed,
}: {
  reports: readonly FloorItem[];
  untossed: ReadonlySet<string>;
}) {
  const { x, y, size } = TRASH_CAN;
  const landed = reports.filter((report) => !untossed.has(report.id));
  const inside = Math.min(landed.length, 3);
  const spilled = Math.min(landed.length, STATION_CAPACITY.friction) - inside;
  const [topX, topY] = project(x + size / 2, y + size / 2, 0.72);
  const [floorX, floorY] = project(x + size + 0.25, y + size / 2);
  return (
    <g>
      {landed.length > 0 ? (
        <title>
          {landed
            .slice(0, 8)
            .map((report) => report.title)
            .join("\n")}
        </title>
      ) : null}
      <Box x={x} y={y} w={size} d={size} h={0.7} fill={shade(MATERIAL.metal, 1)} />
      <polygon
        points={points(
          [x + 0.06, y + 0.06, 0.7],
          [x + size - 0.06, y + 0.06, 0.7],
          [x + size - 0.06, y + size - 0.06, 0.7],
          [x + 0.06, y + size - 0.06, 0.7],
        )}
        fill={shade(MATERIAL.metal, 3)}
      />
      {Array.from({ length: inside }, (_, index) => (
        <PaperBall key={`in:${index}`} cx={topX - 3 + index * 3} cy={topY - (index % 2) * 2} />
      ))}
      {Array.from({ length: spilled }, (_, index) => (
        <PaperBall key={`out:${index}`} cx={floorX + index * 4} cy={floorY + (index % 2) * 3} />
      ))}
    </g>
  );
}

function Desks({ seats, walking }: StationProps) {
  return (
    <g>
      {DESKS.map((desk, index) => {
        const item = seats[index];
        return (
          <g key={`${desk.x}:${desk.y}`}>
            {item && !walking.has(item.id) ? (
              <Robot at={slotPoint("working", index)} item={item} />
            ) : null}
            <Box
              x={desk.x}
              y={desk.y}
              w={DESK_SIZE.w}
              d={DESK_SIZE.d}
              h={0.75}
              fill={MATERIAL.wood}
            />
            <Box
              x={desk.x + 0.1}
              y={desk.y + 0.15}
              z={0.75}
              w={0.6}
              d={0.1}
              h={0.5}
              fill={MATERIAL.screen}
            />
            <Box
              x={desk.x + 1.15}
              y={desk.y + 0.35}
              z={0.75}
              w={0.4}
              d={0.35}
              h={0.05}
              fill={MATERIAL.paper}
            />
          </g>
        );
      })}
    </g>
  );
}

function MailCart({
  items,
  walking,
}: {
  items: readonly FloorItem[];
  walking: ReadonlySet<string>;
}) {
  const cart = MAIL_CART;
  const wheels = [
    [cart.x + 0.1, cart.y + cart.d],
    [cart.x + cart.w, cart.y + cart.d],
    [cart.x + cart.w, cart.y + 0.1],
  ] as const;
  return (
    <g>
      {wheels.map(([wx, wy]) => {
        const [sx, sy] = project(wx, wy, 0.1);
        return <circle key={`${wx}:${wy}`} cx={sx} cy={sy} r={1.8} fill={MATERIAL.robotLine} />;
      })}
      <Box x={cart.x} y={cart.y} z={0.15} w={cart.w} d={cart.d} h={0.5} fill={MATERIAL.metal} />
      <Box
        x={cart.x - 0.12}
        y={cart.y}
        z={0.65}
        w={0.08}
        d={cart.d}
        h={0.55}
        fill={MATERIAL.metal}
      />
      {items
        .filter((item) => !walking.has(item.id))
        .slice(0, STATION_CAPACITY.queued)
        .map((item, index) => (
          <g key={item.id} data-floor-envelope={item.id}>
            <title>{item.title}</title>
            <Box
              x={cart.x + 0.15 + (index % 2) * 0.06}
              y={cart.y + 0.12}
              z={0.65 + index * 0.09}
              w={1.1}
              d={0.66}
              h={0.07}
              fill={MATERIAL.paper}
            />
          </g>
        ))}
    </g>
  );
}

function Copier() {
  return (
    <g>
      <Box x={3.6} y={10.2} w={1} d={0.8} h={0.9} fill={MATERIAL.appliance} />
      <Box
        x={3.68}
        y={10.25}
        z={0.9}
        w={0.85}
        d={0.7}
        h={0.08}
        fill={shade(MATERIAL.appliance, 1)}
      />
      <polygon
        points={points([3.9, 11, 0.48], [4.16, 11, 0.48], [4.16, 11, 0.72], [3.9, 11, 0.72])}
        fill={MATERIAL.hazard}
      />
    </g>
  );
}

function BreakRoom({ seats, walking }: StationProps) {
  const table = COFFEE_TABLE;
  return (
    <g>
      <Box x={17.2} y={7.2} w={2.4} d={0.6} h={0.9} fill={MATERIAL.appliance} />
      <Box x={17.4} y={7.3} z={0.9} w={0.45} d={0.4} h={0.5} fill={shade(MATERIAL.metal, 1)} />
      <Box x={18.2} y={7.4} z={0.9} w={0.16} d={0.16} h={0.18} fill={MATERIAL.paper} />
      <Box x={18.5} y={7.45} z={0.9} w={0.16} d={0.16} h={0.18} fill={MATERIAL.alarm} />
      <Box x={21.1} y={7.3} w={0.55} d={0.55} h={1} fill={MATERIAL.appliance} />
      <Box x={21.18} y={7.38} z={1} w={0.4} d={0.4} h={0.55} fill={MATERIAL.sky} />
      <SeatedRobots station="idle" seats={seats} walking={walking} to={3} />
      <Box x={table.x} y={table.y} w={table.w} d={table.d} h={0.45} fill={MATERIAL.wood} />
      <Box x={table.x + 0.5} y={table.y + 0.15} z={0.45} w={0.7} d={0.5} h={0.12} fill="#f2a7c3" />
      <SeatedRobots station="idle" seats={seats} walking={walking} from={3} facing="back" />
    </g>
  );
}
