/** How CEO mode's card view runs: text and taps, read aloud, or two-way voice. */
export const CEO_VIEW_MODES = ["text", "readAloud", "voice"] as const;
export type CeoViewMode = (typeof CEO_VIEW_MODES)[number];

/** Read aloud and voice are placeholders until their lanes ship. */
export const CEO_READY_VIEW_MODES: ReadonlySet<CeoViewMode> = new Set(["text"]);

/** The mode the card view opens in: the device's last mode while it is available, else text. */
export function ceoViewModeToOpen(remembered: CeoViewMode | undefined): CeoViewMode {
  return remembered !== undefined && CEO_READY_VIEW_MODES.has(remembered) ? remembered : "text";
}
