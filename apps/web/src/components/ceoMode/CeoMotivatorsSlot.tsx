import type { CeoFleetStats, CeoLine } from "@t3tools/contracts/ceoMode";

import { CeoMotivators } from "./motivators/CeoMotivators";

export interface CeoMotivatorsSlotProps {
  readonly fleet: CeoFleetStats | null;
  readonly line: CeoLine | null;
}

/** The full-width band under the CEO mode header: the fleet strip, the burn gauge and the combo. */
export function CeoMotivatorsSlot(props: CeoMotivatorsSlotProps) {
  return (
    <div className="border-b px-4 py-3">
      <CeoMotivators fleet={props.fleet} line={props.line} />
    </div>
  );
}
