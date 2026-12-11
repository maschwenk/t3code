import type { CeoNote, CeoPendingAction } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Toast } from "../../components/ui/Toast";
import { useDeadlinePassed } from "../../lib/clock";
import type { CeoFlash } from "./ceoCardLogic";

// The strip keeps one toast's height whether or not one shows, so the card never jumps.
const STRIP_HEIGHT = 60;
const FLASH_MS = 4_000;

/**
 * Between the card and the fixed actions: the newest undo toast, with older ones stacked above
 * it, a warning when an action did not go through, and otherwise the line's latest quiet note.
 */
export function CeoStatusStrip(props: {
  readonly toasts: ReadonlyArray<CeoPendingAction>;
  readonly note: CeoNote | null;
  readonly flash: { readonly flash: CeoFlash; readonly key: number } | null;
  readonly onUndo: (actionId: string) => void;
  readonly onFlashDismiss: () => void;
}) {
  const [newest, ...older] = props.toasts;
  return (
    <View className="justify-center px-3" style={{ height: STRIP_HEIGHT }}>
      <View className="absolute inset-x-3 gap-2" style={{ bottom: STRIP_HEIGHT }}>
        {props.flash === null ? null : (
          <FlashToast
            key={props.flash.key}
            flash={props.flash.flash}
            onDismiss={props.onFlashDismiss}
          />
        )}
        {older.slice(0, 1).map((action) => (
          <UndoToast key={action.actionId} action={action} onUndo={props.onUndo} />
        ))}
      </View>
      {newest === undefined ? (
        <QuietNote note={props.note} />
      ) : (
        <UndoToast
          action={newest}
          onUndo={props.onUndo}
          fallback={<QuietNote note={props.note} />}
        />
      )}
    </View>
  );
}

function UndoToast(props: {
  readonly action: CeoPendingAction;
  readonly onUndo: (actionId: string) => void;
  readonly fallback?: ReactNode;
}) {
  const gt = useGT();
  // Undo is too late once the action starts committing.
  const passed = useDeadlinePassed(Date.parse(props.action.commitsAt));
  if (passed) return props.fallback ?? null;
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
