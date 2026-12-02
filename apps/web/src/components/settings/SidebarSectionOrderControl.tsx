import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import type { SidebarSectionKey } from "@t3tools/contracts/settings";
import { msg, useGT, useMessages } from "gt-react";
import { Button } from "../ui/button";

const SECTION_LABELS: Record<SidebarSectionKey, string> = {
  working: msg("Working"),
  active: msg("Pinned and active"),
  snoozed: msg("Snoozed"),
  settled: msg("Settled"),
};

export function SidebarSectionOrderControl(props: {
  order: readonly SidebarSectionKey[];
  onChange: (order: SidebarSectionKey[]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const move = (index: number, offset: -1 | 1) => {
    const next = [...props.order];
    const [moved] = next.splice(index, 1);
    if (moved === undefined) return;
    next.splice(index + offset, 0, moved);
    props.onChange(next);
  };

  return (
    <ol aria-label={gt`Sidebar section order`} className="w-full space-y-0.5 sm:w-56">
      {props.order.map((key, index) => {
        const section = m(SECTION_LABELS[key]);
        return (
          <li
            key={key}
            className="flex items-center gap-1 rounded-md border border-border/60 py-0.5 pr-0.5 pl-2.5"
          >
            <span className="min-w-0 flex-1 truncate text-sm">{section}</span>
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Move ${{ section }} up`}
              disabled={index === 0}
              onClick={() => move(index, -1)}
            >
              <ArrowUpIcon />
            </Button>
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Move ${{ section }} down`}
              disabled={index === props.order.length - 1}
              onClick={() => move(index, 1)}
            >
              <ArrowDownIcon />
            </Button>
          </li>
        );
      })}
    </ol>
  );
}
