import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, GlobeIcon, SendIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Textarea } from "../ui/textarea";
import { type CeoPick, ceoSharedOutsideEffect } from "./ceoCard.logic";

export const SHORTCUT_CONTEXT = { context: { ceoModeOpen: true } };

export interface KeyHint {
  readonly text: string;
  /** The key's name as `aria-keyshortcuts` spells it. */
  readonly aria: string;
}

export function keyHint(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
): KeyHint | null {
  const label = shortcutLabelForCommand(keybindings, command, SHORTCUT_CONTEXT);
  if (label === null) return null;
  return label === "Right" ? { text: "→", aria: "ArrowRight" } : { text: label, aria: label };
}

/** What answers do outside the thread in the user's name, marked so it can't pass for thread work. */
export function OutsideEffect(props: { readonly id: string; readonly children: ReactNode }) {
  return (
    <p
      id={props.id}
      className="flex min-w-0 items-start gap-2 px-3 pb-3 text-sm text-warning-foreground sm:px-4"
      data-ceo-outside-effect
    >
      <GlobeIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0 whitespace-pre-wrap">{props.children}</span>
    </p>
  );
}

/**
 * A card's numbered answers, each with its key, what it sends (expandable) and what it does
 * outside the thread; an effect every answer shares is said once above them.
 */
export function CeoPickList(props: {
  /** `ceoCardKey` of the card, so a new card's messages start collapsed. */
  readonly cardKey: string;
  readonly picks: ReadonlyArray<CeoPick>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly disabled: boolean;
  readonly onPick: (pick: CeoPick) => void;
  /** The writer's note on what an answer means, shown in place of its message. */
  readonly explanationOf?: (pick: CeoPick) => string | null | undefined;
}) {
  const gt = useGT();
  const pickIds = useId();
  const sharedEffect = ceoSharedOutsideEffect(props.picks);
  const sharedEffectId = `${pickIds}-shared-effect`;
  const [expandedMessages, setExpandedMessages] = useState<ReadonlySet<string>>(() => new Set());
  const toggleMessage = (key: string) =>
    setExpandedMessages((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  if (props.picks.length === 0) return null;
  return (
    <>
      {sharedEffect === null ? null : (
        <OutsideEffect id={sharedEffectId}>{sharedEffect}</OutsideEffect>
      )}
      <ol aria-label={gt`Answers`} className="m-0 flex list-none flex-col gap-2 p-0">
        {props.picks.map((pick, index) => {
          const command = `ceo.option.${index + 1}` as KeybindingCommand;
          const hint = index < 4 ? keyHint(props.keybindings, command) : null;
          const expandKey = `${props.cardKey}:${pick.action.kind}:${pick.action.index}`;
          const expanded = expandedMessages.has(expandKey);
          const explanation = props.explanationOf?.(pick)?.trim();
          const detail = expanded ? pick.message : explanation || pick.message;
          // Said once above the answers when every one of them does the same.
          const effect = sharedEffect === null ? pick.outsideEffect : null;
          const effectId =
            sharedEffect === null
              ? `${pickIds}-${pick.action.kind}-${pick.action.index}-effect`
              : sharedEffectId;
          return (
            <li
              key={`${pick.action.kind}:${pick.action.index}`}
              className={cn(
                "flex min-w-0 flex-col rounded-xl border bg-foreground/[0.025] transition-colors hover:border-primary/50 hover:bg-primary/5",
                pick.recommended ? "border-primary/40" : "border-border",
              )}
            >
              <div className="flex min-w-0 items-start">
                <Button
                  size="multiline"
                  variant="ghost"
                  className="min-w-0 flex-1 items-start justify-start"
                  disabled={props.disabled}
                  aria-keyshortcuts={hint?.aria}
                  aria-describedby={pick.outsideEffect === null ? undefined : effectId}
                  onClick={() => props.onPick(pick)}
                >
                  {hint === null ? null : (
                    <Kbd aria-hidden variant="outline">
                      {hint.text}
                    </Kbd>
                  )}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
                    <span className="flex flex-wrap items-baseline gap-x-2 text-base font-semibold">
                      {pick.label}
                      {pick.recommended ? (
                        <span className="text-xs font-medium text-primary" aria-hidden>
                          <T>Recommended</T>
                        </span>
                      ) : null}
                    </span>
                    {!detail || detail === pick.label || detail === pick.outsideEffect ? null : (
                      <span
                        className={cn(
                          "text-sm font-normal text-muted-foreground",
                          expanded || explanation ? "whitespace-pre-wrap" : "truncate",
                        )}
                        data-ceo-option-message
                      >
                        {detail}
                      </span>
                    )}
                  </span>
                </Button>
                {pick.message === null ? null : (
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    className="me-2 mt-2"
                    aria-expanded={expanded}
                    aria-label={gt`Message for ${{ label: pick.label }}`}
                    onClick={() => toggleMessage(expandKey)}
                  >
                    <ChevronDownIcon
                      className={cn("transition-transform", expanded && "rotate-180")}
                    />
                  </Button>
                )}
              </div>
              {/* Always in view: what the pick does in the user's name beyond the thread. */}
              {effect === null ? null : <OutsideEffect id={effectId}>{effect}</OutsideEffect>}
            </li>
          );
        })}
      </ol>
    </>
  );
}

/** The reply box under a card: Enter sends, Shift+Enter adds a line, Escape closes it. */
export function CeoReplyForm(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly text: string;
  readonly disabled: boolean;
  readonly onTextChange: (text: string) => void;
  readonly onSend: () => void;
  readonly onClose: () => void;
}) {
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        props.onSend();
      }}
    >
      <Textarea
        autoFocus
        size="sm"
        aria-label={props.label}
        placeholder={props.placeholder}
        value={props.text}
        disabled={props.disabled}
        onChange={(event) => props.onTextChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            props.onClose();
            return;
          }
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            props.onSend();
          }
        }}
      />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" size="xs" variant="ghost-muted" onClick={props.onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="xs" disabled={props.disabled || props.text.trim().length === 0}>
          <SendIcon />
          <T context="verb">Send</T>
        </Button>
      </div>
    </form>
  );
}
