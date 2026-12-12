import {
  type CeoCard,
  type CeoLineReason,
  type CeoLooseEnd,
  CEO_QUESTION_UNREAD_REASON,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import {
  ceoBriefNotice,
  ceoCardChoices,
  ceoCardText,
  ceoLooseEnds,
  ceoLooseEndUnowned,
  ceoSharedOutsideEffect,
  type CeoBriefNotice,
  type CeoCardChoice,
} from "./ceoCardLogic";

const REASON_ICONS: Record<CeoLineReason, AppSymbolName> = {
  waiting: "questionmark.bubble",
  finished: "checkmark.circle",
  idle: "clock",
  settled_too_early: "exclamationmark.circle",
};

/**
 * What one card says: why it is in the line, what happened, what it needs, what is left loose,
 * and the answers with what each one sends.
 */
export function CeoCardContent(props: {
  readonly card: CeoCard;
  readonly onChoice: (choice: CeoCardChoice) => void;
}) {
  const gt = useGT();
  const nowMs = useNowMinuteMs();
  const { card } = props;
  const text = ceoCardText(card);
  const choices = ceoCardChoices(card);
  const sharedOutside = ceoSharedOutsideEffect(choices);
  const looseEnds = ceoLooseEnds(card);
  const notice = ceoBriefNotice(card);
  const reason =
    card.reason === "waiting"
      ? gt`Waiting on you`
      : card.reason === "finished"
        ? gt`Finished`
        : card.reason === "idle"
          ? gt({ context: "a thread the user has seen that is not running" })`Still open`
          : gt`Settled too early`;
  return (
    // Not flex-1: inside the card's scroll view, a flexed child would not lengthen what scrolls.
    <View className="gap-3 px-5 pt-5 pb-4">
      <View className="flex-row items-center gap-2">
        <View className="flex-row items-center gap-1.5 rounded-full bg-grouped-card px-2.5 py-1">
          <DecorativeIcon name={REASON_ICONS[card.reason]} size={13} />
          <AppText textRole="caption" className="font-t3-semibold text-secondary-foreground">
            {reason}
          </AppText>
        </View>
        <AppText textRole="caption" className="text-foreground-muted">
          {relativeTime(card.since, nowMs)}
        </AppText>
      </View>
      {text.title === null ? null : (
        <AppText
          textRole="footnote"
          className="font-t3-semibold text-foreground-secondary"
          numberOfLines={2}
        >
          {text.title}
        </AppText>
      )}
      {text.headline === null ? null : (
        <AppText textRole="title" className="font-t3-bold">
          {text.headline}
        </AppText>
      )}
      {text.needs === null ? null : (
        <View className="gap-0.5">
          <AppText textRole="label" className="font-t3-semibold text-foreground-muted">
            {gt({ context: "label before what a thread needs from the user" })`Needs`}
          </AppText>
          <AppText textRole="body">{text.needs}</AppText>
        </View>
      )}
      {text.question === null ? null : (
        <View className="gap-0.5">
          <AppText textRole="label" className="font-t3-semibold text-foreground-muted">
            {gt({ context: "label before the question a thread asked" })`Asks`}
          </AppText>
          <AppText textRole="body" className="text-foreground-secondary">
            {text.question}
          </AppText>
        </View>
      )}
      {looseEnds.length === 0 ? null : <LooseEnds ends={looseEnds} />}
      {notice === null ? null : <BriefNotice notice={notice} />}
      {card.questionUnread ? (
        <AppText textRole="footnote" className="text-foreground-muted">
          {/* Untranslated on purpose: the server's refusal, word for word. */}
          {CEO_QUESTION_UNREAD_REASON}
        </AppText>
      ) : card.question?.answeredBy === "thread" ? (
        <AppText textRole="footnote" className="text-foreground-muted">
          {card.question.kind === "approval"
            ? gt`Approvals are answered in the thread. Open it to approve or deny.`
            : gt`This question can only be answered in the thread. Open it to answer.`}
        </AppText>
      ) : null}
      {choices.length > 0 ? (
        <View className="mt-1 gap-2">
          {sharedOutside === null ? null : (
            <OutsideEffect
              text={gt({
                context: "what every answer on the card does beyond the thread, in the user's name",
              })`Every answer, outside this thread: ${{ effect: sharedOutside }}`}
            />
          )}
          {choices.map((choice) => (
            <Choice
              key={`${choice.action.kind}:${choice.action.index}`}
              choice={choice}
              outsideSaidAbove={sharedOutside !== null}
              onPress={() => props.onChoice(choice)}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function BriefNotice(props: { readonly notice: CeoBriefNotice }) {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-2">
      {props.notice === "writing" ? (
        <AppActivityIndicator colorClassName="accent-foreground-muted" />
      ) : (
        <DecorativeIcon
          name={props.notice === "failed" ? "exclamationmark.triangle" : "info.circle"}
          size={15}
          tintColorClassName="accent-icon-muted"
        />
      )}
      <AppText textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
        {props.notice === "writing"
          ? gt`Writing the brief. You don't have to wait for it.`
          : props.notice === "failed"
            ? gt`The brief could not be written. You can still act on the card.`
            : gt`Quick brief from the run summary; nothing was checked.`}
      </AppText>
    </View>
  );
}

/** An icon next to text that already says what it means, so screen readers skip it. */
function DecorativeIcon(props: {
  readonly name: AppSymbolName;
  readonly size: number;
  readonly tintColorClassName?: string;
}) {
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <SymbolView
        name={props.name}
        size={props.size}
        tintColorClassName={props.tintColorClassName ?? "accent-secondary-foreground"}
      />
    </View>
  );
}

/**
 * The loose ends, the ones nobody owns and the ones left running first, each saying who owns it
 * and, when it is left running, that it costs money.
 */
function LooseEnds(props: { readonly ends: ReadonlyArray<CeoLooseEnd> }) {
  const gt = useGT();
  return (
    <View className="gap-1.5">
      <AppText textRole="label" className="font-t3-semibold text-foreground-muted">
        {gt({ context: "label before what a thread left unfinished" })`Loose ends`}
      </AppText>
      {props.ends.map((end) => {
        const unowned = ceoLooseEndUnowned(end);
        const owner = unowned ? gt`No owner` : gt`Owned by ${{ owner: end.coveredBy ?? "" }}`;
        const running = end.kind === "resource" ? gt`Left running, costs money` : null;
        return (
          <View key={`${end.kind}\n${end.what}`} className="gap-0.5">
            <AppText textRole="body">{end.what}</AppText>
            <AppText
              textRole="caption"
              className={
                unowned || running !== null ? "text-warning-foreground" : "text-foreground-muted"
              }
            >
              {running === null ? owner : `${owner} · ${running}`}
            </AppText>
          </View>
        );
      })}
    </View>
  );
}

/** What answers do outside the thread in the user's name, always shown, with a warning mark. */
function OutsideEffect(props: { readonly text: string }) {
  return (
    <View className="flex-row items-start gap-1.5 px-2 pt-1">
      <DecorativeIcon
        name="exclamationmark.triangle"
        size={13}
        tintColorClassName="accent-warning-foreground"
      />
      <AppText textRole="footnote" className="min-w-0 flex-1 text-warning-foreground">
        {props.text}
      </AppText>
    </View>
  );
}

/**
 * An answer button. Under it, what it does outside the thread in the user's name, always shown
 * unless the card already says it once for every answer, then what it sends to the thread's
 * agent, one line until that line is tapped. One tap on the button still picks it.
 */
function Choice(props: {
  readonly choice: CeoCardChoice;
  /** Every answer does the same outside the thread, and the card says so above the answers. */
  readonly outsideSaidAbove: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { choice } = props;
  const outside =
    choice.outsideEffect === null
      ? null
      : gt({
          context: "what an answer does beyond the thread, in the user's name",
        })`Outside this thread: ${{
          effect: choice.outsideEffect,
        }}`;
  // VoiceOver still reads it with each answer, for someone who goes straight to the buttons.
  const button = <ChoiceButton choice={choice} hint={outside} onPress={props.onPress} />;
  const shownBelow = props.outsideSaidAbove ? null : outside;
  if (choice.message === null && shownBelow === null) return button;
  const sends =
    choice.message === null
      ? null
      : gt({ context: "what an answer button sends to the thread's agent" })`Sends: ${{
          message: choice.message,
        }}`;
  return (
    <View className="gap-1">
      {button}
      {shownBelow === null ? null : <OutsideEffect text={shownBelow} />}
      {sends === null ? null : (
        <ChoiceMessage
          sends={sends}
          expanded={expanded}
          onToggle={() => setExpanded((open) => !open)}
        />
      )}
    </View>
  );
}

function ChoiceMessage(props: {
  readonly sends: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { sends, expanded } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={sends}
      accessibilityHint={expanded ? gt`Shows it on one line` : gt`Shows all of it`}
      accessibilityState={{ expanded }}
      onPress={props.onToggle}
      // Below only: the answer button sits just above.
      hitSlop={{ bottom: 8 }}
      className="flex-row items-start gap-1.5 px-2 py-2 active:opacity-70"
    >
      <AppText
        textRole="footnote"
        className="min-w-0 flex-1 text-foreground-muted"
        numberOfLines={expanded ? 0 : 1}
      >
        {sends}
      </AppText>
      <DecorativeIcon
        name={expanded ? "chevron.up" : "chevron.down"}
        size={11}
        tintColorClassName="accent-icon-muted"
      />
    </Pressable>
  );
}

function ChoiceButton(props: {
  readonly choice: CeoCardChoice;
  /** Read after the label: what the answer does outside the thread. */
  readonly hint: string | null;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { choice } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        choice.recommended
          ? gt({ context: "an answer button the brief recommends" })`${{
              label: choice.label,
            }}, recommended`
          : choice.label
      }
      accessibilityHint={props.hint ?? undefined}
      onPress={props.onPress}
      className={cn(
        "min-h-12 flex-row items-center gap-2 rounded-2xl px-4 py-3 active:opacity-70",
        choice.recommended ? "bg-primary" : "bg-grouped-card",
      )}
    >
      <AppText
        className={cn(
          "min-w-0 flex-1 font-t3-semibold",
          choice.recommended ? "text-primary-foreground" : "text-secondary-foreground",
        )}
        numberOfLines={2}
      >
        {choice.label}
      </AppText>
      {choice.recommended ? (
        <SymbolView name="star.fill" size={13} tintColorClassName="accent-primary-foreground" />
      ) : null}
    </Pressable>
  );
}
