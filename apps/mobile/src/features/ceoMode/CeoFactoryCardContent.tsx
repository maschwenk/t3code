import type { CeoFactoryCard, CeoFactoryCardKind, FactoryTaskKind } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { relativeTime } from "../../lib/time";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { askBodyMarkdownProps } from "./askMarkdown";
import { Choice, DecorativeIcon, OutsideEffect } from "./CeoCardContent";
import {
  type CeoCardChoice,
  ceoFactoryChoices,
  ceoFactoryHeading,
  type CeoFactoryOptionText,
  ceoSharedOutsideEffect,
} from "./ceoCardLogic";

/**
 * The fixed options' labels and what each does, in the user's language. A decision's options are
 * the lead's own words and do nothing outside T3, so they stay as sent.
 */
export function useCeoFactoryOptionText(): CeoFactoryOptionText {
  const gt = useGT();
  return (card, key) => {
    switch (`${card.kind}.${key}`) {
      case "split_approval.start":
        return {
          label: gt({ context: "start the agent factory's workers" })`Start`,
          outsideEffect: gt`Starts workers on these tasks. The lead merges each approved pull request and checks it after merge.`,
        };
      case "split_approval.start_full_stop":
        return {
          label: gt`Start as full stop`,
          outsideEffect: gt`Starts workers on these tasks. Each approved pull request comes back here before it merges.`,
        };
      case "split_approval.redo":
        return {
          label: gt`Ask the lead to redo the split`,
          outsideEffect: gt`Cancels these tasks and has the lead split the document again.`,
        };
      case "split_approval.cancel":
        return {
          label: gt({ context: "cancel an agent factory project" })`Cancel`,
          outsideEffect: gt`Cancels the project. No workers start.`,
        };
      case "merge.merge":
        return {
          label: gt({ context: "merge a pull request" })`Merge`,
          outsideEffect: gt`The lead merges the pull request, then checks it after merge.`,
        };
      case "merge.hold":
        return {
          label: gt({ context: "keep a pull request unmerged for now" })`Hold`,
          outsideEffect: gt`Leaves the pull request open. Bring the card back from the factory board.`,
        };
      case "failed_proof.retry":
        return {
          label: gt`Retry the proof`,
          outsideEffect: gt`Runs the after-merge check again.`,
        };
      case "failed_proof.revert":
        return {
          label: gt({ context: "undo a merged change" })`Revert`,
          outsideEffect: gt`The lead opens a pull request that reverts the change.`,
        };
      case "failed_proof.investigate":
        return {
          label: gt`Let the lead investigate`,
          outsideEffect: gt`The lead looks into why the check failed.`,
        };
      case "failed_proof.stop":
        return {
          label: gt({ context: "give up on an agent factory task" })`Stop`,
          outsideEffect: gt`Marks the task failed. Nothing more runs for it.`,
        };
      case "approval.approve":
        return {
          label: gt({ context: "approve an action" })`Approve`,
          outsideEffect: gt`Lets the agent do what this card names, in your name.`,
        };
      case "approval.deny":
        return {
          label: gt({ context: "refuse an action" })`Deny`,
          outsideEffect: gt`Tells the agent no.`,
        };
      default:
        return null;
    }
  };
}

const ASK_BODY_VIEW = {
  altText: (alt: string) => (
    <AppText textRole="body" className="text-foreground-muted">
      {alt}
    </AppText>
  ),
  openWebLink: (href: string) => void tryOpenWebLink(href, "external-link"),
};

function useKindLabel(): (kind: CeoFactoryCardKind) => string {
  const gt = useGT();
  return (kind) =>
    ({
      split_approval: gt`Approve the plan`,
      decision: gt({ context: "a question the user decides" })`Decision`,
      approval: gt`Needs your approval`,
      failed_proof: gt`After-merge check failed`,
      merge: gt`Ready to merge`,
    })[kind];
}

function useTaskKindLabel(): (kind: FactoryTaskKind) => string {
  const gt = useGT();
  return (kind) =>
    ({
      bug_fix: gt`Bug fix`,
      feature: gt({ context: "a kind of task" })`Feature`,
      perf: gt({ context: "a kind of task" })`Performance`,
      refactor: gt({ context: "a kind of task" })`Refactor`,
      other: gt({ context: "a kind of task" })`Other`,
    })[kind];
}

/**
 * An agent-factory ask as a card: where it comes from, the ask, its context (a split's proposed
 * tasks), the pull request, then its options with what each does.
 */
export function CeoFactoryCardContent(props: {
  readonly card: CeoFactoryCard;
  readonly onChoice: (choice: CeoCardChoice) => void;
  /** On a device that may only watch this machine: the card reads, but its options don't act. */
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const nowMs = useNowMinuteMs();
  const kindLabel = useKindLabel();
  const taskKindLabel = useTaskKindLabel();
  const { card } = props;
  const optionText = useCeoFactoryOptionText();
  const markdownStyles = useMarkdownPreviewStyles();
  const choices = ceoFactoryChoices(card, optionText);
  const sharedOutside = ceoSharedOutsideEffect(choices);
  const pullRequestUrl = card.pullRequestUrl;
  return (
    <View className="gap-2 px-3 pt-3 pb-4">
      <View className="flex-row items-center gap-2">
        <View className="flex-row items-center gap-1.5 rounded-full bg-grouped-card px-2.5 py-1">
          <DecorativeIcon name="wrench.and.screwdriver" size={13} />
          <AppText textRole="caption" className="font-t3-semibold text-secondary-foreground">
            {kindLabel(card.kind)}
          </AppText>
        </View>
        <AppText textRole="caption" className="text-foreground-muted">
          {gt`Agent factory · ${{ age: relativeTime(card.since, nowMs) }}`}
        </AppText>
      </View>
      <AppText
        textRole="footnote"
        className="font-t3-semibold text-foreground-secondary"
        numberOfLines={2}
      >
        {ceoFactoryHeading(card)}
      </AppText>
      <AppText textRole="title" className="font-t3-bold">
        {card.title}
      </AppText>
      {card.body.trim() === "" ? null : (
        <SelectableMarkdownText
          {...askBodyMarkdownProps(card.body, ASK_BODY_VIEW)}
          textStyle={markdownStyles.nativeTextStyle}
        />
      )}
      {card.tasks.length === 0 ? null : (
        <View className="gap-1 rounded-2xl bg-grouped-card px-3 py-2">
          <AppText textRole="label" className="font-t3-semibold text-foreground-muted">
            {gt`Proposed tasks`}
          </AppText>
          {card.tasks.map((task, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- the lead may give two tasks one title; the split's order is their identity
            <View key={index} className="gap-0.5 py-1">
              <AppText textRole="body" numberOfLines={2}>
                {task.title}
              </AppText>
              <AppText textRole="caption" className="text-foreground-muted" numberOfLines={1}>
                {[
                  taskKindLabel(task.kind),
                  task.complexity === "complex" ? gt({ context: "a hard task" })`Complex` : null,
                  task.model ?? gt`no model set`,
                ]
                  .filter((part) => part !== null)
                  .join(" · ")}
              </AppText>
            </View>
          ))}
        </View>
      )}
      {pullRequestUrl === null ? null : (
        <Pressable
          accessibilityRole="link"
          className="py-2"
          onPress={() => void tryOpenWebLink(pullRequestUrl, "pull-request")}
        >
          <AppText className="text-primary">{gt`Open the pull request`}</AppText>
        </Pressable>
      )}
      {choices.length > 0 ? (
        <View className="mt-1 gap-2">
          {sharedOutside === null ? null : <OutsideEffect text={sharedOutside} />}
          {choices.map((choice) => (
            <Choice
              key={choice.action.index}
              choice={choice}
              explanation={null}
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
