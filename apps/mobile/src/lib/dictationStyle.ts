/** Hex's dictation styles: full sentences, texting, short lines, or the model's exact words. */
export type DictationStyle = "polished" | "casual" | "notes" | "verbatim";

export const DICTATION_STYLES: ReadonlyArray<DictationStyle> = [
  "polished",
  "casual",
  "notes",
  "verbatim",
];

export const DEFAULT_DICTATION_STYLE: DictationStyle = "polished";
