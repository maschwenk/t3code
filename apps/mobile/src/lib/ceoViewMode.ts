/** How CEO mode's card view runs: text and taps, read aloud, or two-way voice. */
export const CEO_VIEW_MODES = ["text", "readAloud", "voice"] as const;
export type CeoViewMode = (typeof CEO_VIEW_MODES)[number];

const TEXT_ONLY: ReadonlySet<CeoViewMode> = new Set(["text"]);
const EVERY_MODE: ReadonlySet<CeoViewMode> = new Set(CEO_VIEW_MODES);

/** Read aloud and voice need the machine's voice and this app build's voice audio. */
export function ceoReadyViewModes(voice: boolean): ReadonlySet<CeoViewMode> {
  return voice ? EVERY_MODE : TEXT_ONLY;
}

/** The mode the card view opens in: the device's last mode while it is available, else text. */
export function ceoViewModeToOpen(
  remembered: CeoViewMode | undefined,
  ready: ReadonlySet<CeoViewMode>,
): CeoViewMode {
  return remembered !== undefined && ready.has(remembered) ? remembered : "text";
}
