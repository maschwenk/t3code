import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const CEO_VIEW_MODES = ["text", "read_aloud", "voice"] as const;
export type CeoViewMode = (typeof CEO_VIEW_MODES)[number];

/** The modes this build can run. Read aloud and two-way voice join when they are built. */
export const CEO_VIEW_MODES_READY: ReadonlySet<CeoViewMode> = new Set<CeoViewMode>(["text"]);

const STORAGE_KEY = "t3code:ceo-mode:view-mode:v1";
const CeoViewModeSchema = Schema.Literals(CEO_VIEW_MODES);

/** The mode this device used last. One this build cannot run yet reads as text. */
export function useCeoViewMode(): readonly [CeoViewMode, (mode: CeoViewMode) => void] {
  const [stored, setStored] = useLocalStorage<CeoViewMode, CeoViewMode>(
    STORAGE_KEY,
    "text",
    CeoViewModeSchema,
  );
  return [CEO_VIEW_MODES_READY.has(stored) ? stored : "text", setStored] as const;
}
