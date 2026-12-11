import { part, plural, useGT } from "gt-react-native";

import type { CeoSessionSummary } from "./ceoCardLogic";

/** A visit's wrap-up, "12 cards: 8 sent, 2 settled, 2 snoozed; 18 working", without the kinds at 0. */
export function CeoSummaryText(props: {
  readonly summary: CeoSessionSummary;
  readonly working: number;
}) {
  const gt = useGT();
  const { summary } = props;
  const kinds = [
    summary.sent > 0 ? gt`${{ count: String(summary.sent) }} sent` : null,
    summary.settled > 0 ? gt`${{ count: String(summary.settled) }} settled` : null,
    summary.snoozed > 0 ? gt`${{ count: String(summary.snoozed) }} snoozed` : null,
    summary.skipped > 0 ? gt`${{ count: String(summary.skipped) }} skipped` : null,
  ].filter((kind) => kind !== null);
  const cards = gt`${plural(
    { count: summary.cards },
    {
      one: part`${{ count: summary.cards }} card`,
      other: part`${{ count: summary.cards }} cards`,
    },
  )}`;
  return gt`${{ cards }}: ${{ kinds: kinds.join(", ") }}; ${{ working: String(props.working) }} working`;
}
