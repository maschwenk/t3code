import { CEO_QUESTION_UNREAD_REASON } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { cn } from "../../lib/cn";
import type { CeoCardAllows } from "./ceoCardLogic";

/**
 * The actions every card has, brief or not: settle, snooze, skip, open the thread, reply. The ones
 * the thread can't take while it waits on an answer are off, with the reason read out.
 */
export function CeoFixedActions(props: {
  /** A factory card, which has no thread to settle or snooze. */
  readonly factory?: boolean;
  /** False while a factory card's lead has not started, so there is no thread to open. */
  readonly opens: boolean;
  readonly settleLabel: string;
  readonly replying: boolean;
  readonly allows: CeoCardAllows;
  /** False on a device that may only watch this machine: only Open works. */
  readonly canAct: boolean;
  readonly onSettle: () => void;
  readonly onSnooze: () => void;
  readonly onSkip: () => void;
  readonly onOpen: () => void;
  readonly onReply: () => void;
}) {
  const gt = useGT();
  const { allows } = props;
  const watchOnly = gt`Only someone who can run agents on this machine can answer cards.`;
  const inThread = !props.canAct
    ? watchOnly
    : allows.replyOff === "unread"
      ? // Untranslated on purpose: the server's refusal, word for word.
        CEO_QUESTION_UNREAD_REASON
      : allows.replyOff === "approval"
        ? gt`Open the thread to answer an approval.`
        : gt`Open the thread to answer this question.`;
  return (
    <View className="flex-row gap-1 px-2 pt-2">
      <FixedAction
        icon="checkmark.circle"
        label={props.settleLabel}
        disabled={!allows.settle}
        hint={
          allows.settle
            ? undefined
            : !props.canAct
              ? watchOnly
              : props.factory === true
                ? gt`A factory card has no thread to settle. Answer it or skip it.`
                : allows.replyOff === "approval" || allows.replyOff === "unread"
                  ? inThread
                  : gt`It waits on your answer. Answer or snooze it first.`
        }
        onPress={props.onSettle}
      />
      <FixedAction
        icon="moon"
        label={gt({ context: "verb, snooze a thread" })`Snooze`}
        disabled={!allows.snooze}
        hint={
          allows.snooze
            ? gt`Snoozes until 8 AM tomorrow.`
            : props.factory === true && props.canAct
              ? gt`A factory card can't be snoozed. Skip it for now.`
              : inThread
        }
        onPress={props.onSnooze}
      />
      <FixedAction
        icon="arrow.uturn.forward"
        label={gt({ context: "verb, move a card to the back" })`Skip`}
        disabled={!props.canAct}
        hint={props.canAct ? gt`Moves the card to the back of the line.` : watchOnly}
        onPress={props.onSkip}
      />
      <FixedAction
        icon="arrow.up.right"
        label={gt({ context: "verb, open a thread" })`Open`}
        disabled={!props.opens}
        hint={
          !props.opens
            ? gt`The project's lead hasn't started yet.`
            : props.factory === true
              ? gt`Leaves CTO mode and opens the project's lead thread.`
              : gt`Leaves CTO mode and opens the thread.`
        }
        onPress={props.onOpen}
      />
      <FixedAction
        icon="text.bubble"
        label={gt({ context: "verb, reply to a thread" })`Reply`}
        selected={props.replying}
        disabled={!allows.reply}
        hint={
          !props.canAct
            ? watchOnly
            : allows.replyOff === null
              ? undefined
              : allows.replyOff === "choices"
                ? gt`This question takes one of its choices.`
                : inThread
        }
        onPress={props.onReply}
      />
    </View>
  );
}

function FixedAction(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly hint?: string | undefined;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={{ disabled: props.disabled === true, selected: props.selected === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "min-h-14 flex-1 items-center justify-center gap-1 rounded-2xl py-2 active:opacity-70",
        props.selected ? "bg-grouped-card" : undefined,
        props.disabled ? "opacity-40" : undefined,
      )}
    >
      <SymbolView name={props.icon} size={22} tintColorClassName="accent-icon" />
      <AppText
        textRole="caption"
        className="font-t3-medium text-foreground-secondary"
        numberOfLines={1}
      >
        {props.label}
      </AppText>
    </Pressable>
  );
}

export function CeoAssistantComposer(props: { readonly onAsk: (question: string) => void }) {
  const gt = useGT();
  const [question, setQuestion] = useState("");
  const ask = () => {
    if (question.trim()) props.onAsk(question.trim());
  };
  return (
    <View className="mx-3 mt-1 flex-row items-center rounded-full bg-grouped-card pl-4 pr-1">
      <AppTextInput
        className="min-w-0 flex-1 py-2"
        value={question}
        placeholder={gt`Ask your assistant…`}
        accessibilityLabel={gt`Ask your assistant to check this card`}
        onChangeText={setQuestion}
        maxLength={2000}
        returnKeyType="send"
        onSubmitEditing={ask}
      />
      <IconButton
        accessibilityLabel={gt`Check for updates`}
        icon="arrow.up.circle"
        variant="primary"
        disabled={!question.trim()}
        onPress={ask}
      />
    </View>
  );
}

/** A typed reply to the card's thread: it answers the open question when the question takes text. */
export function CeoReplyComposer(props: {
  readonly value: string;
  readonly answersQuestion: boolean;
  /** In place of the thread's wording, such as a factory card's ask for the lead. */
  readonly placeholder?: string | undefined;
  readonly onChange: (text: string) => void;
  readonly onSend: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const empty = props.value.trim() === "";
  return (
    <View className="flex-row items-end gap-2 px-3 pt-2">
      <IconButton accessibilityLabel={gt`Cancel the reply`} icon="xmark" onPress={props.onCancel} />
      <AppTextInput
        autoFocus
        multiline
        value={props.value}
        onChangeText={props.onChange}
        placeholder={
          props.placeholder ??
          (props.answersQuestion ? gt`Answer the question` : gt`Message this thread`)
        }
        accessibilityLabel={props.answersQuestion ? gt`Answer` : gt`Message`}
        className="max-h-32 min-w-0 flex-1"
      />
      <IconButton
        accessibilityLabel={gt`Send`}
        icon="arrow.up.circle"
        variant="primary"
        disabled={empty}
        onPress={props.onSend}
      />
    </View>
  );
}
