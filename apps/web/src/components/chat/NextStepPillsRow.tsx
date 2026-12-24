import type { NextStepPill } from "@t3tools/contracts/nextSteps";
import { T, useGT, Var } from "gt-react";
import { useEffect, useRef } from "react";

import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const PICK_CODES = ["Digit1", "Digit2", "Digit3", "Digit4"] as const;

/** ⌥1–⌥4 pick the pill at that position; Option on macOS changes `key`, so match `code`. */
function nextStepPickIndex(
  event: Pick<KeyboardEvent, "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "code">,
): number | null {
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return null;
  const index = PICK_CODES.indexOf(event.code as (typeof PICK_CODES)[number]);
  return index < 0 ? null : index;
}

function PillButton({
  label,
  detail,
  shortcut,
  variant,
  onClick,
}: {
  readonly label: string;
  readonly detail: string;
  readonly shortcut: string | null;
  readonly variant: "glass-nested" | "ghost-muted";
  readonly onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button type="button" variant={variant} size="xs" onClick={onClick} />}
      >
        {label}
      </TooltipTrigger>
      <TooltipPopup side="top">
        {detail}
        {shortcut === null ? null : (
          <span className="ms-2 text-muted-foreground">
            <T>
              <Var>{shortcut}</Var> · ⌥-click to edit first
            </T>
          </span>
        )}
      </TooltipPopup>
    </Tooltip>
  );
}

/**
 * The model's likely next messages, then Settle and Snooze until tomorrow. Click sends a pill as
 * the next message; Option-click puts it in the composer to edit first.
 */
export function NextStepPillsRow({
  pills,
  showSettle,
  showSnooze,
  onSend,
  onEdit,
  onSettle,
  onSnooze,
}: {
  readonly pills: ReadonlyArray<NextStepPill>;
  readonly showSettle: boolean;
  readonly showSnooze: boolean;
  readonly onSend: (pill: NextStepPill) => void;
  readonly onEdit: (pill: NextStepPill) => void;
  readonly onSettle: () => void;
  readonly onSnooze: () => void;
}) {
  const view = useOwnerWindow();
  const rowRef = useRef<HTMLDivElement>(null);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for ⌥1–⌥4 on the document while this composer has focus.
  useEffect(() => {
    if (pills.length === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const index = nextStepPickIndex(event);
      const pill = index === null ? undefined : pills[index];
      const form = rowRef.current?.closest("form");
      if (
        pill === undefined ||
        !isElementOfAnyWindow(event.target) ||
        !form?.contains(event.target)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onSend(pill);
    };
    view.addEventListener("keydown", onKeyDown, { capture: true });
    return () => view.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [pills, onSend, view]);

  return (
    <div
      ref={rowRef}
      role="group"
      aria-label={gt`Next steps`}
      data-testid="next-step-pills"
      className="flex flex-wrap items-center gap-1.5 px-2.5 pt-2.5 pb-1"
    >
      {pills.map((pill, index) => (
        <PillButton
          key={pill.label}
          label={pill.label}
          detail={pill.detail || pill.message}
          shortcut={`⌥${index + 1}`}
          variant="glass-nested"
          onClick={(event) => (event.altKey ? onEdit(pill) : onSend(pill))}
        />
      ))}
      {showSettle ? (
        <PillButton
          label={gt({ context: "verb, moves a thread out of the active list" })`Settle`}
          detail={gt`Move this thread out of your active list.`}
          shortcut={null}
          variant="ghost-muted"
          onClick={onSettle}
        />
      ) : null}
      {showSnooze ? (
        <PillButton
          label={gt`Snooze until tomorrow`}
          detail={gt`Hide this thread until tomorrow morning.`}
          shortcut={null}
          variant="ghost-muted"
          onClick={onSnooze}
        />
      ) : null}
    </div>
  );
}
