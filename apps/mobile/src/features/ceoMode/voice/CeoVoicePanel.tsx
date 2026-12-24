import {
  ceoVoiceReceipt,
  type CeoVoiceAction,
  type CeoVoiceBubble,
  type CeoVoiceView,
} from "@t3tools/client-runtime/ceo-voice";
import type { CeoNote } from "@t3tools/contracts/ceoMode";
import { useGT } from "gt-react-native";
import { useRef } from "react";
import { Linking, ScrollView, type ScrollViewInstance, View } from "react-native";

import { type AppSymbolName, SymbolView } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { cn } from "../../../lib/cn";
import { useDeadlinePassed } from "../../../lib/clock";
import type { CeoVoiceRoute } from "../../../native/ceoVoiceAudio";
import type { CeoVoiceProblem } from "./useCeoVoice";

/**
 * Voice and read-aloud on the card view: what the voice is doing, the last thing Claude did (the
 * voice can reword it; this is what happened), what was said, and the mic and wake controls.
 */
export function CeoVoicePanel(props: {
  readonly view: CeoVoiceView | null;
  readonly problem: CeoVoiceProblem | null;
  readonly route: CeoVoiceRoute | null;
  readonly echoCancellation: boolean;
  /** The user chose read-aloud: the mic is off. */
  readonly muted: boolean;
  /** A call or another app took the audio; Resume takes it back. */
  readonly paused: boolean;
  /** Set when the voice is on another card than the one shown. */
  readonly voiceCardTitle: string | null;
  readonly notes: readonly CeoNote[];
  /** Actions still inside their undo window, by the line. */
  readonly undoableIds: ReadonlySet<string>;
  readonly undoneIds: ReadonlySet<string>;
  readonly onUndo: (actionId: string) => void;
  readonly onToggleMic: () => void;
  readonly onWake: () => void;
  readonly onRetry: () => void;
  readonly onResume: () => void;
}) {
  const gt = useGT();
  const view = props.view;
  const scroll = useRef<ScrollViewInstance>(null);
  const follow = useRef(true);
  const action = view?.actions.at(-1) ?? null;
  const usage = view?.usage ?? null;
  const paused = props.paused && props.problem === null;
  return (
    <View className="gap-2 px-3 pb-1">
      <View className="flex-row items-center gap-2">
        <StateDot view={view} problem={props.problem} paused={paused} />
        <AppText
          textRole="footnote"
          className="min-w-0 flex-1 font-t3-semibold text-foreground"
          numberOfLines={1}
          accessibilityLiveRegion="polite"
        >
          <CeoVoiceStateText view={view} problem={props.problem} paused={paused} />
        </AppText>
        {props.route === null || props.route.output === "" ? null : (
          <View className="max-w-32 flex-row items-center gap-1">
            <SymbolView
              name={props.route.headphones ? "headphones" : "speaker.wave.2"}
              size={11}
              tintColorClassName="accent-icon"
            />
            <AppText
              textRole="caption"
              className="min-w-0 shrink text-foreground-muted"
              numberOfLines={1}
            >
              {props.route.output}
            </AppText>
          </View>
        )}
        {usage === null ? null : (
          <AppText textRole="caption" className="tabular-nums text-foreground-muted">
            {gt`$${{ spent: usage.todayUsd.toFixed(2) }} of $${{ cap: String(usage.capUsd) }} today`}
          </AppText>
        )}
      </View>
      {!props.echoCancellation && props.route?.headphones !== true ? (
        <AppText textRole="caption" className="text-warning-foreground">
          {gt`Echo cancellation is off on this phone. Use headphones so the voice doesn't hear itself.`}
        </AppText>
      ) : null}
      {props.voiceCardTitle === null ? null : (
        <AppText textRole="caption" className="text-foreground-muted" numberOfLines={1}>
          {gt`The voice is still on: ${{ title: props.voiceCardTitle }}`}
        </AppText>
      )}
      {action === null ||
      (action.actionId !== null && !props.undoableIds.has(action.actionId)) ? null : (
        <CeoVoiceActionRow
          key={action.key}
          action={action}
          receipt={ceoVoiceReceipt(action, props.notes)}
          undoable={action.actionId !== null && props.undoableIds.has(action.actionId)}
          undone={action.actionId !== null && props.undoneIds.has(action.actionId)}
          onUndo={props.onUndo}
        />
      )}
      {view === null || view.bubbles.length === 0 ? null : (
        <ScrollView
          ref={scroll}
          style={{ maxHeight: 100 }}
          contentContainerClassName="gap-1"
          onScrollBeginDrag={() => {
            follow.current = false;
          }}
          onScrollEndDrag={({ nativeEvent: e }) => {
            follow.current =
              e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 16;
          }}
          onMomentumScrollEnd={({ nativeEvent: e }) => {
            follow.current =
              e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 16;
          }}
          onContentSizeChange={() => {
            if (follow.current) scroll.current?.scrollToEnd({ animated: false });
          }}
        >
          {view.bubbles.map((bubble) => (
            <CeoVoiceBubbleRow key={bubble.turn} bubble={bubble} />
          ))}
        </ScrollView>
      )}
      <View className="flex-row gap-2">
        {props.problem?.kind === "permission" ? (
          <Button
            size="compact"
            tone="primary"
            label={gt`Open Settings`}
            onPress={() => void Linking.openSettings()}
          />
        ) : null}
        {/* Back from Settings with the microphone allowed, Try again starts the voice. */}
        {props.problem === null ? null : (
          <Button
            size="compact"
            tone={props.problem.kind === "permission" ? "secondary" : "primary"}
            label={gt`Try again`}
            onPress={props.onRetry}
          />
        )}
        {paused ? (
          <Button size="compact" tone="primary" label={gt`Resume`} onPress={props.onResume} />
        ) : null}
        <Button
          size="compact"
          tone={props.muted ? "primary" : "secondary"}
          icon={props.muted ? "mic" : "speaker.wave.2"}
          label={props.muted ? gt`Talk` : gt`Mute`}
          accessibilityHint={
            props.muted
              ? gt`Turns the microphone on, so you can answer by voice.`
              : gt`Turns the microphone off. The voice keeps reading cards.`
          }
          onPress={props.onToggleMic}
        />
        {view?.phase === "asleep" && !paused ? (
          <Button size="compact" tone="secondary" label={gt`Wake`} onPress={props.onWake} />
        ) : null}
      </View>
    </View>
  );
}

function StateDot(props: {
  readonly view: CeoVoiceView | null;
  readonly problem: CeoVoiceProblem | null;
  readonly paused: boolean;
}) {
  const phase = props.view?.phase ?? "starting";
  // Paused first: a long pause hangs up the stream, which ends its phase until the audio is back.
  const className =
    props.problem !== null
      ? "bg-danger-foreground"
      : props.paused
        ? "bg-warning-foreground"
        : phase === "ended" || phase === "capped"
          ? "bg-danger-foreground"
          : phase === "live"
            ? "bg-primary"
            : phase === "asleep"
              ? "bg-foreground-muted"
              : "bg-warning-foreground";
  return <View className={cn("size-2 rounded-full", className)} />;
}

function CeoVoiceStateText(props: {
  readonly view: CeoVoiceView | null;
  readonly problem: CeoVoiceProblem | null;
  readonly paused: boolean;
}) {
  const gt = useGT();
  const { view, problem } = props;
  if (problem?.kind === "busy") return gt`Voice is off while a dictation records.`;
  if (problem?.kind === "permission") {
    return gt`Talking needs the microphone. Allow it for T3 in Settings.`;
  }
  if (problem?.kind === "audio") return gt`Audio stopped: ${{ message: problem.message }}`;
  if (problem?.kind === "ended") return problem.message ?? gt`Voice ended.`;
  if (props.paused) return gt`Paused: a call or another app has the audio.`;
  if (view === null) return gt`Starting voice`;
  switch (view.phase) {
    case "starting":
      return view.reconnecting ? gt`Reconnecting` : gt`Connecting`;
    case "connecting":
      return gt`Connecting`;
    case "live":
      if (view.working) return gt`Working on it`;
      if (view.muted) return view.playing ? gt`Reading aloud` : gt`Read aloud is on`;
      if (view.userSpeaking) return gt`Listening`;
      return view.playing ? gt`Speaking` : gt`Live: say what to do`;
    case "asleep":
      return gt`Asleep. Talk or tap Wake to go on.`;
    case "capped":
      return view.note ?? gt`Voice stopped for today.`;
    case "ended":
      return view.failure?.message ?? view.note ?? gt`Voice ended.`;
  }
}

function CeoVoiceActionRow(props: {
  readonly action: CeoVoiceAction;
  readonly receipt: CeoNote | undefined;
  readonly undoable: boolean;
  readonly undone: boolean;
  readonly onUndo: (actionId: string) => void;
}) {
  const gt = useGT();
  const { action } = props;
  const windowPassed = useDeadlinePassed(action.undoUntilMs);
  const outcome = props.undone ? "undone" : (props.receipt?.kind ?? action.outcome);
  const canUndo =
    outcome === "pending" && action.actionId !== null && props.undoable && !windowPassed;
  const failed = outcome === "stale" || outcome === "failed";
  const icon: AppSymbolName =
    outcome === "undone"
      ? "arrow.uturn.backward"
      : failed
        ? "exclamationmark.triangle"
        : outcome === "pending"
          ? "clock"
          : "checkmark.circle";
  const status =
    outcome === "undone"
      ? gt`Undone`
      : failed
        ? gt`Nothing changed`
        : canUndo
          ? gt`Sending in a moment`
          : outcome === "pending"
            ? gt`Check thread for delivery`
            : gt`Done`;
  return (
    <View
      className={cn(
        "flex-row items-center gap-3 rounded-2xl px-3 py-2",
        failed ? "border border-warning-border bg-warning" : "bg-grouped-card",
      )}
      accessibilityLiveRegion="assertive"
    >
      <SymbolView
        name={icon}
        size={18}
        tintColorClassName={failed ? "accent-warning-foreground" : "accent-icon"}
      />
      <View className="min-w-0 flex-1">
        <AppText textRole="footnote" className="font-t3-semibold text-foreground" numberOfLines={2}>
          {props.receipt?.kind === "sent" ? props.receipt.text : action.summary}
        </AppText>
        <AppText textRole="caption" className="text-foreground-muted" numberOfLines={1}>
          {gt`${{ status }} · ${{ title: action.title }}`}
        </AppText>
      </View>
      {canUndo && action.actionId !== null ? (
        <Button
          size="compact"
          tone="primary"
          label={gt`Undo`}
          onPress={() => {
            if (action.actionId !== null) props.onUndo(action.actionId);
          }}
        />
      ) : null}
    </View>
  );
}

function CeoVoiceBubbleRow(props: { readonly bubble: CeoVoiceBubble }) {
  const gt = useGT();
  const { bubble } = props;
  const user = bubble.speaker === "user";
  return (
    <View
      className={cn(
        "max-w-[85%] rounded-2xl px-3 py-1.5",
        user ? "self-end bg-primary/15" : "self-start bg-grouped-card",
      )}
    >
      <AppText textRole="caption" className="text-foreground">
        {user && bubble.via === "typed" ? gt`Typed: ${{ text: bubble.text }}` : bubble.text}
      </AppText>
    </View>
  );
}
