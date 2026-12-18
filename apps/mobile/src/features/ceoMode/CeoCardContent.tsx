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
  readonly onRefresh: () => void;
  readonly onAskThread: ((text: string) => void) | undefined;
  readonly onChoice: (choice: CeoCardChoice) => void;
  /** On a device that may only watch this machine: the card reads, but nothing on it acts. */
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const nowMs = useNowMinuteMs();
  const { card } = props;
  const text = ceoCardText(card);
  const [expanded, setExpanded] = useState(false);
  const brief = card.brief.status === "ready" ? card.brief.brief : null;
  const heading = text.question ?? text.needs ?? text.headline;
  const unknown = brief?.refreshId ? brief.unverified : [];
  const choices = ceoCardChoices(card);
  const sharedOutside = ceoSharedOutsideEffect(choices);
  const ends = ceoLooseEnds(card);
  const running = ends.filter((end) => end.kind === "resource");
  const looseEnds = ends.filter((end) => end.kind !== "resource");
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
    <View className="gap-2 px-3 pt-3 pb-4">
      <View className="flex-row items-center gap-2">
        <View className="flex-row items-center gap-1.5 rounded-full bg-grouped-card px-2.5 py-1">
          <DecorativeIcon name={REASON_ICONS[card.reason]} size={13} />
          <AppText textRole="caption" className="font-t3-semibold text-secondary-foreground">
            {reason}
          </AppText>
        </View>
        <AppText textRole="caption" className="text-foreground-muted">
          {brief
            ? gt`Brief · ${{ age: relativeTime(brief.writtenAt, nowMs) }}`
            : relativeTime(card.since, nowMs)}
        </AppText>
        <Pressable
          className={cn("ml-auto py-2", props.disabled && "opacity-50")}
          accessibilityRole="button"
          accessibilityState={{ disabled: props.disabled }}
          disabled={props.disabled}
          hitSlop={5}
          onPress={props.onRefresh}
        >
          <AppText
            textRole="footnote"
            className="font-t3-semibold text-primary"
          >{gt`Refresh`}</AppText>
        </Pressable>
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
      {heading ? (
        <AppText textRole="title" className="font-t3-bold">
          {heading}
        </AppText>
      ) : null}
      {text.headline && text.headline !== heading ? (
        <AppText textRole="body" className="text-foreground-secondary">
          {text.headline}
        </AppText>
      ) : null}
      {unknown.length ? (
        <View className="gap-1">
          <AppText textRole="footnote">{gt`Still unverified · ${{ facts: unknown.join(" ") }}`}</AppText>
          {props.onAskThread ? (
            <Pressable
              accessibilityRole="button"
              className="py-2"
              onPress={() =>
                props.onAskThread?.(
                  gt`Please check and report back on the following. ${{ facts: unknown.join(" ") }}`,
                )
              }
            >
              <AppText className="text-primary">{gt`Ask the thread to check`}</AppText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {running.length ? <LooseEnds ends={running} /> : null}
      {looseEnds.length ||
      (text.needs && text.needs !== heading && text.needs !== text.headline) ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="py-2"
          >
            <AppText textRole="footnote" className="text-primary">
              {expanded ? gt`Hide context` : gt`More context`}
            </AppText>
          </Pressable>
          {expanded ? (
            <>
              {text.needs && text.needs !== heading && text.needs !== text.headline ? (
                <AppText>{text.needs}</AppText>
              ) : null}
              {looseEnds.length ? <LooseEnds ends={looseEnds} /> : null}
            </>
          ) : null}
        </>
      ) : null}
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
          {sharedOutside === null ? null : <OutsideEffect text={sharedOutside} />}
          {choices.map((choice) => (
            <Choice
              key={`${choice.action.kind}:${choice.action.index}`}
              choice={choice}
              explanation={
                choice.action.kind === "option"
                  ? brief?.options[choice.action.index]?.explanation
                  : null
              }
              outsideSaidAbove={sharedOutside !== null}
              disabled={props.disabled}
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
export function DecorativeIcon(props: {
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
        const owner = end.coveredBy;
        const running = end.kind === "resource" ? gt`Left running, costs money` : null;
        return (
          <View key={`${end.kind}\n${end.what}`} className="gap-0.5">
            <AppText textRole="body">{end.what}</AppText>
            {running || owner ? (
              <AppText
                textRole="caption"
                className={running ? "text-warning-foreground" : "text-foreground-muted"}
              >
                {[owner, running].filter(Boolean).join(" · ")}
              </AppText>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/** What answers do outside the thread in the user's name, always shown, with a warning mark. */
export function OutsideEffect(props: { readonly text: string }) {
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

export function Choice(props: {
  readonly choice: CeoCardChoice;
  readonly explanation: string | null | undefined;
  readonly outsideSaidAbove: boolean;
  /** On a device that may only watch this machine. */
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { choice } = props;
  const [expanded, setExpanded] = useState(false);
  const outside = props.outsideSaidAbove ? null : choice.outsideEffect;
  const explanation =
    props.explanation?.trim() || (!expanded && !choice.outsideEffect ? choice.message : null);
  return (
    <View
      className={cn(
        "rounded-2xl border bg-grouped-card",
        choice.recommended ? "border-primary" : "border-transparent",
      )}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityHint={choice.recommended ? gt`Recommended` : undefined}
        accessibilityState={{ disabled: props.disabled }}
        disabled={props.disabled}
        onPress={props.onPress}
        className={cn(
          "min-h-12 justify-center gap-1 px-4 py-3 active:opacity-70",
          props.disabled && "opacity-50",
        )}
      >
        <AppText className="font-t3-semibold">{choice.label}</AppText>
        {explanation && explanation !== choice.label && explanation !== outside ? (
          <AppText
            textRole="footnote"
            numberOfLines={props.explanation ? undefined : 2}
            className="text-foreground-secondary"
          >
            {explanation}
          </AppText>
        ) : null}
        {outside ? <OutsideEffect text={outside} /> : null}
      </Pressable>
      {choice.message && choice.message !== choice.label ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="gap-1 px-4 pb-3 pt-1"
          onPress={() => setExpanded(!expanded)}
        >
          <AppText textRole="caption" className="text-foreground-muted">
            {expanded ? gt`Hide details` : gt`Show message to thread`}
          </AppText>
          {expanded ? <AppText textRole="footnote">{choice.message}</AppText> : null}
        </Pressable>
      ) : null}
    </View>
  );
}
