import type { CeoFleetStats, CeoLine } from "@t3tools/contracts";

export interface CeoMotivatorsSlotProps {
  readonly fleet: CeoFleetStats | null;
  readonly line: CeoLine | null;
}

/**
 * The full-width band under the CEO mode header for the fleet strip and the burn gauge. Empty
 * until they are built in `./motivators`.
 */
export function CeoMotivatorsSlot(_props: CeoMotivatorsSlotProps) {
  return null;
}
