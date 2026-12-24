import { serverClockOffset } from "@t3tools/client-runtime/clock";
import type { CeoNote, CeoPendingAction } from "@t3tools/contracts/ceoMode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Toast } from "../../components/ui/Toast";
import { useDeadlinePassed } from "../../lib/clock";
import { type CeoFlash, ceoUndoDeadlineMs } from "./ceoCardLogic";

// The strip keeps one toast's height whether or not one shows, so the card never jumps.
const STRIP_HEIGHT = 60;
const FLASH_MS = 4_000;

/**
 * Between the card and the fixed actions: an undo toast for each action waiting to commit, the
 * newest on the strip and older ones stacked above it, a warning when an action did not go
 * through, and otherwise the line's latest quiet note.
 */
export function CeoStatusStrip(props: {
  readonly environmentId: EnvironmentId;
  /** When the machine stamped the line the toasts come from. */
  readonly lineAsOf: string;
  /** Newest first. */
  readonly toasts: ReadonlyArray<CeoPendingAction>;
  readonly note: CeoNote | null;
  readonly flash: { readonly flash: CeoFlash; readonly key: number } | null;
  readonly onUndo: (actionId: string) => void;
  readonly onFlashDismiss: () => void;
}) {
  // Oldest first, so the newest lands at the bottom of the stack, on the strip itself.
  const stacked = [...props.toasts].reverse();
  const note = <QuietNote note={props.note} />;
  return (
    <View className="justify-center px-3" style={{ height: STRIP_HEIGHT }}>
      {props.toasts.length === 0 ? note : null}
      <View pointerEvents="box-none" className="absolute inset-x-3 bottom-1 gap-2">
        {props.flash === null ? null : (
          <FlashToast
            key={props.flash.key}
            flash={props.flash.flash}
            onDismiss={props.onFlashDismiss}
          />
        )}
        {stacked.map((action, index) => (
          <UndoToast
            key={action.actionId}
            action={action}
            environmentId={props.environmentId}
            lineAsOf={props.lineAsOf}
            onUndo={props.onUndo}
            fallback={index === stacked.length - 1 ? note : null}
          />
        ))}
      </View>
    </View>
  );
}

function UndoToast(props: {
  readonly action: CeoPendingAction;
  readonly environmentId: EnvironmentId;
  readonly lineAsOf: string;
  readonly onUndo: (actionId: string) => void;
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  // Undo is too late once the action starts committing. The toast mounts when its action first
  // shows, about when the machine stamped that line.
  const [deadlineMs] = useState(() =>
    ceoUndoDeadlineMs(props.action.commitsAt, {
      serverOffsetMs: serverClockOffset(props.environmentId),
      lineAsOf: props.lineAsOf,
      lineShownAtMs: Date.now(),
    }),
  );
  const passed = useDeadlinePassed(deadlineMs);
  if (passed) return props.fallback;
  return (
    <Toast
      singleLine
      message={props.action.summary}
      description={props.action.title}
      action={{ label: gt`Undo`, onPress: () => props.onUndo(props.action.actionId) }}
    />
  );
}

function FlashToast(props: { readonly flash: CeoFlash; readonly onDismiss: () => void }) {
  const gt = useGT();
  const [hideAtMs] = useState(() => Date.now() + FLASH_MS);
  const passed = useDeadlinePassed(hideAtMs);
  if (passed) return null;
  const message =
    props.flash.kind === "tooLate"
      ? gt`Too late to undo. It already went through.`
      : props.flash.kind === "stale"
        ? gt`Nothing was done: ${{ reason: props.flash.reason }}`
        : gt`That did not reach the machine: ${{ message: props.flash.message }}`;
  return <Toast tone="warning" message={message} onDismiss={props.onDismiss} />;
}

function QuietNote(props: { readonly note: CeoNote | null }) {
  if (props.note === null) return null;
  return (
    <AppText
      textRole="footnote"
      className="px-2 text-center text-foreground-muted"
      numberOfLines={2}
      accessibilityLiveRegion="polite"
    >
      {props.note.text}
    </AppText>
  );
}
