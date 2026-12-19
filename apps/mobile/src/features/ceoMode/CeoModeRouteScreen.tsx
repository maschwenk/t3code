import { useAtomValue } from "@effect/atom-react";
import { CommonActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CeoActInput,
  type CeoAnyCard,
  type CeoCardAction,
  ceoCardId,
  ceoFactoryActionOf,
  ceoLineCards,
  EnvironmentId,
  ceoCardOpens,
  isCeoFactoryCard,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import { Platform, View, type ViewInstance } from "react-native";
import { KeyboardAvoidingView, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ceoReadyViewModes, ceoViewModeToOpen, type CeoViewMode } from "../../lib/ceoViewMode";
import { uuidv4 } from "../../lib/uuid";
import { ceoVoiceAudio } from "../../native/ceoVoiceAudio";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { ENVIRONMENT_REQUEST_INTERRUPTED, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { setCeoModeEnvironmentOnScreen } from "../agent-awareness/notificationNavigation";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { CeoAssistantComposer, CeoFixedActions, CeoReplyComposer } from "./CeoCardActions";
import { CeoCardContent } from "./CeoCardContent";
import { CeoFactoryCardContent } from "./CeoFactoryCardContent";
import {
  ceoActionClaims,
  ceoCardAllows,
  ceoCardKey,
  ceoChimeStep,
  ceoFactoryHeading,
  ceoSessionReducer,
  ceoSessionSummary,
  type CeoSessionSummary,
  ceoSwipeAction,
  type CeoSwipeDirection,
  ceoTallyKind,
  ceoUndoToasts,
  ceoVisibleCards,
  ceoWatchOnly,
  EMPTY_CEO_SESSION,
  NO_CEO_CHIMES,
} from "./ceoCardLogic";
import { playCeoChime } from "./ceoChime";
import { CeoModeHeader } from "./CeoModeHeader";
import {
  ceoModeEnvironment,
  isCeoModeOff,
  useCeoModeEnvironments,
  useCeoViewResubscribes,
  useCeoVoiceMachine,
} from "./ceoModeState";
import { CeoStatusStrip } from "./CeoStatusStrip";
import { CeoSummaryText } from "./CeoSummaryText";
import { CeoSwipeCard } from "./CeoSwipeCard";
import { showCeoWrapUp } from "./ceoWrapUp";
import { launchCardIntoFleet } from "./motivators/ceoFleetLaunch";
import { CeoVoicePanel } from "./voice/CeoVoicePanel";
import { ceoActionWakesVoice, ceoVoiceOffered } from "./voice/ceoVoiceRules";
import { useCeoVoice } from "./voice/useCeoVoice";

type CeoModeRouteScreenProps = StaticScreenProps<{ readonly environmentId: string }>;

/** CTO mode's full-screen card view for one machine. Swiping down, or the chevron, leaves it. */
export function CeoModeRouteScreen({ route }: CeoModeRouteScreenProps) {
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  return (
    <CeoModeScreen
      key={environmentId}
      environmentId={environmentId}
      onLeave={() => navigation.goBack()}
      onShowEnvironment={(next) =>
        navigation.dispatch(CommonActions.setParams({ environmentId: String(next) }))
      }
    />
  );
}

function CeoModeScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly onLeave: () => void;
  readonly onShowEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const selectDetail = useSelectWorkspaceDetail();
  const environments = useCeoModeEnvironments();
  const view = useEnvironmentQuery(
    ceoModeEnvironment.view({ environmentId: props.environmentId, input: {} }),
  );
  useCeoViewResubscribes(
    view,
    environments.some((environment) => environment.environmentId === props.environmentId),
  );
  // A device paired to only watch this machine reads the cards but can't answer, skip or undo.
  const canAct = useAtomValue(ceoModeEnvironment.act.permissionAtom(props.environmentId));
  const act = useAtomCommand(ceoModeEnvironment.act, { reportFailure: false });
  const factoryAct = useAtomCommand(ceoModeEnvironment.factoryAct, { reportFailure: false });
  const undo = useAtomCommand(ceoModeEnvironment.undo, { reportFailure: false });
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [session, dispatch] = useReducer(ceoSessionReducer, EMPTY_CEO_SESSION);
  const [chimes, setChimes] = useState(NO_CEO_CHIMES);
  const [reply, setReply] = useState<{ readonly cardKey: string; readonly text: string } | null>(
    null,
  );
  // Where the top card sits, measured when an answer flies it into the header's fleet strip.
  const cardSlot = useRef<ViewInstance>(null);
  const [claims] = useState(ceoActionClaims);
  // The card a committed drag claimed, acted on once it has flown out.
  const swipeClaim = useRef<string | null>(null);

  const line = view.data?.line ?? null;
  if (line !== null && line !== session.line) dispatch({ type: "line", line });
  const cards = line === null ? null : ceoVisibleCards(line, session);
  if (line !== null) {
    const next = ceoChimeStep(chimes, line);
    if (next !== chimes) setChimes(next);
  }
  // The motivators' mute; until the saved choice loads, a phone muted earlier must not chime.
  const soundsMuted = AsyncResult.isSuccess(preferences)
    ? preferences.value.ceoSoundsMuted === true
    : true;
  const chime = useEffectEvent(() => playCeoChime(soundsMuted));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays the chime, a native sound, each time a new card lands on the empty line
  useEffect(() => {
    if (chimes.count > 0) chime();
  }, [chimes.count]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the notification handler which machine's card view is open, until it closes
  useEffect(() => {
    setCeoModeEnvironmentOnScreen(props.environmentId);
    return () => setCeoModeEnvironmentOnScreen(null);
  }, [props.environmentId]);

  const voiceMachine = useCeoVoiceMachine(props.environmentId);
  // Set once voice ran on this visit: from then on it stays through a dropped connection.
  const [voiceUsed, setVoiceUsed] = useState(false);
  const readyModes = ceoReadyViewModes(
    ceoVoiceAudio !== null && ceoVoiceOffered(voiceMachine, voiceUsed),
  );
  // Why voice fell back to text on this visit (capped, not set up); kept until a mode is picked.
  const [voiceStopped, setVoiceStopped] = useState<string | null>(null);
  const mode: CeoViewMode =
    voiceStopped !== null
      ? "text"
      : ceoViewModeToOpen(
          AsyncResult.isSuccess(preferences) ? preferences.value.ceoModeLastMode : undefined,
          readyModes,
        );
  const changeMode = (next: CeoViewMode) => {
    if (!readyModes.has(next)) return;
    setVoiceStopped(null);
    if (next !== mode) void savePreferences({ ceoModeLastMode: next });
  };
  const voice = useCeoVoice({
    environmentId: props.environmentId,
    active: mode !== "text",
    muted: mode === "readAloud",
    soundsMuted,
    title: gt`CTO mode`,
    onMuteChange: (next) => changeMode(next ? "readAloud" : "voice"),
  });
  if (voice.session !== null && !voiceUsed) setVoiceUsed(true);
  const voiceView = voice.view;
  if (voiceView?.textFallback === true && voiceStopped === null) {
    setVoiceStopped(voiceView.note ?? voiceView.failure?.message ?? gt`Voice stopped.`);
  }
  const [voiceUndone, setVoiceUndone] = useState<ReadonlySet<string>>(() => new Set());
  const voiceWorking = voiceView?.working === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a light tap when the working sound starts, felt with the phone in hand
  useEffect(() => {
    if (voiceWorking) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
  }, [voiceWorking]);
  const voiceUnavailableHint =
    Platform.OS !== "ios"
      ? gt`Voice is on iPhone only for now.`
      : ceoVoiceAudio === null
        ? gt`Needs a newer build of the app.`
        : gt`Needs a newer T3 on this machine.`;

  const failureText = (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success") return "";
    if (isAtomCommandInterrupted(result)) return m(ENVIRONMENT_REQUEST_INTERRUPTED);
    const error = squashAtomCommandFailure(result);
    return error instanceof Error && error.message.trim() !== ""
      ? error.message
      : gt`The request failed.`;
  };

  /** The machine's call for an action on a card; null when a factory card doesn't take it. */
  const request = (
    card: CeoAnyCard,
    action: CeoCardAction,
    via: CeoActInput["via"],
    clientActionId: string,
  ) => {
    if (!isCeoFactoryCard(card)) {
      return act({
        environmentId: props.environmentId,
        input: {
          threadId: card.threadId,
          briefKey: card.briefKey,
          action,
          via,
          source: "mobile",
          clientActionId,
        },
      });
    }
    const factoryAction = ceoFactoryActionOf(card, action);
    return factoryAction === null
      ? null
      : factoryAct({
          environmentId: props.environmentId,
          input: {
            askId: card.askId,
            cardKey: card.cardKey,
            action: factoryAction,
            via,
            source: "mobile",
            clientActionId,
          },
        });
  };

  /** Sends an action on a card already claimed, and gives the claim back once it is answered. */
  const send = async (card: CeoAnyCard, action: CeoCardAction, via: CeoActInput["via"]) => {
    const cardKey = ceoCardKey(card);
    const clientActionId = uuidv4();
    const sent = request(card, action, via, clientActionId);
    if (sent === null) {
      claims.release(cardKey);
      return;
    }
    // A tap that acts counts as activity: it wakes a sleeping voice, which then reads the next card.
    if (ceoActionWakesVoice(action)) voice.wake();
    const changesLine = action.kind !== "open";
    // A factory answer starts no thread, so nothing flies into the fleet.
    if (!isCeoFactoryCard(card) && ceoTallyKind(action, card) === "sent") {
      cardSlot.current?.measureInWindow((x, y, width, height) =>
        launchCardIntoFleet({
          threadId: card.threadId,
          title: card.title,
          from: { x, y, width, height },
        }),
      );
    }
    if (changesLine) {
      dispatch({ type: "acting", cardKey, clientActionId, skip: action.kind === "skip" });
    }
    // Promise.finally rather than try/finally, which the React Compiler cannot compile yet.
    const result = await sent.finally(() => claims.release(cardKey));
    if (!changesLine) return;
    if (result._tag === "Success") {
      dispatch({
        type: "acted",
        cardKey,
        clientActionId,
        result: result.value,
        tally: ceoTallyKind(action, card),
      });
    } else {
      dispatch({ type: "actFailed", cardKey, clientActionId, message: failureText(result) });
    }
  };

  /** Acts on a card unless an action on it is already out; says whether this one went. */
  const runAction = (card: CeoAnyCard, action: CeoCardAction, via: CeoActInput["via"]) => {
    if (!canAct || !claims.claim(ceoCardKey(card))) return false;
    void send(card, action, via);
    return true;
  };

  const undoAction = async (actionId: string) => {
    if (!canAct) return;
    dispatch({ type: "undoing", actionId });
    const result = await undo({ environmentId: props.environmentId, input: { actionId } });
    if (result._tag === "Success") {
      dispatch({ type: "undoAnswered", actionId, undone: result.value.outcome === "undone" });
      if (result.value.outcome === "undone") {
        setVoiceUndone((undone) => new Set(undone).add(actionId));
      }
    } else {
      dispatch({ type: "undoFailed", actionId, message: failureText(result) });
    }
  };

  const wrapUp = () => {
    const summary = ceoSessionSummary(session);
    if (summary !== null) showCeoWrapUp(summary, line?.working ?? 0);
  };
  const leave = () => {
    claims.leave();
    wrapUp();
    props.onLeave();
  };
  /** Opens the card's thread; a factory card's is its project's lead thread. */
  const openThread = (card: CeoAnyCard) => {
    if (!ceoCardOpens(card)) return;
    // Only a thread card's open is recorded, so the next-step model learns from it; a device that
    // may only watch opens it without recording.
    if (canAct && !isCeoFactoryCard(card) && !runAction(card, { kind: "open" }, "tap")) return;
    wrapUp();
    selectDetail({
      name: "Thread",
      params: {
        environmentId: String(props.environmentId),
        threadId: String(isCeoFactoryCard(card) ? card.leadThreadId : card.threadId),
      },
    });
  };
  const onSwipeRelease = (card: CeoAnyCard, direction: CeoSwipeDirection) => {
    if (direction === "down") {
      claims.leave();
      return;
    }
    const cardKey = ceoCardKey(card);
    swipeClaim.current = claims.claim(cardKey) ? cardKey : null;
  };
  const onSwipe = (card: CeoAnyCard, direction: CeoSwipeDirection) => {
    if (direction === "down") {
      leave();
      return;
    }
    const cardKey = ceoCardKey(card);
    // A tap took the card first; its action stands.
    if (swipeClaim.current !== cardKey) return;
    swipeClaim.current = null;
    void send(card, ceoSwipeAction(direction), "swipe");
  };

  const current = cards?.[0] ?? null;
  const currentKey = current === null ? null : ceoCardKey(current);
  const allows =
    current === null
      ? null
      : canAct
        ? ceoCardAllows(current)
        : ceoWatchOnly(ceoCardAllows(current));
  const replying = reply !== null && reply.cardKey === currentKey && allows?.reply === true;
  const sendReply = () => {
    if (current === null || reply === null) return;
    const text = reply.text.trim();
    if (text === "") return;
    if (runAction(current, { kind: "reply", text }, "typed")) setReply(null);
  };

  const index = environments.findIndex(
    (environment) => environment.environmentId === props.environmentId,
  );
  const nextEnvironment =
    environments.length > 1 && index >= 0
      ? environments[(index + 1) % environments.length]
      : undefined;
  const switchedOff = isCeoModeOff(view.failure);
  const undoable = line === null || !canAct ? [] : ceoUndoToasts(line.pending, session.undoing);
  // The voice panel shows the voice's latest action with its Undo; the strip keeps every other one.
  const panelActionId =
    mode === "text" || keyboardVisible ? null : (voiceView?.actions.at(-1)?.actionId ?? null);
  const toasts = undoable.filter((action) => action.actionId !== panelActionId);
  const voiceCardId =
    voiceView?.card == null ? null : (voiceView.card.askId ?? voiceView.card.threadId);
  const voiceCard =
    voiceCardId === null || line === null || current === null || voiceCardId === ceoCardId(current)
      ? undefined
      : ceoLineCards(line).find((card) => ceoCardId(card) === voiceCardId);
  const voiceCardTitle =
    voiceCard === undefined
      ? null
      : isCeoFactoryCard(voiceCard)
        ? `${ceoFactoryHeading(voiceCard)}: ${voiceCard.title}`
        : voiceCard.title;
  // While the keyboard is up the card needs the room more than the quiet note does.
  const stripShown = line !== null && !switchedOff && !(keyboardVisible && toasts.length === 0);
  const settleLabel =
    current !== null && !isCeoFactoryCard(current) && current.reason === "settled_too_early"
      ? gt({ context: "leave a thread settled" })`Keep settled`
      : gt({ context: "verb, settle a thread" })`Settle`;

  return (
    // The keyboard shortens the screen instead of covering it, so the card scrolls above a reply.
    <KeyboardAvoidingView
      automaticOffset
      behavior="height"
      className="flex-1 bg-screen"
      style={{ paddingTop: insets.top + 4 }}
    >
      <CeoModeHeader
        counts={line === null ? null : { toGo: cards?.length ?? 0, working: line.working }}
        fleet={view.data?.fleet ?? null}
        line={line}
        mode={mode}
        readyModes={readyModes}
        unavailableHint={voiceUnavailableHint}
        onModeChange={changeMode}
        environment={
          nextEnvironment === undefined || index < 0
            ? null
            : {
                label: environments[index]!.label,
                onNext: () => props.onShowEnvironment(nextEnvironment.environmentId),
              }
        }
        onLeave={leave}
      />
      <View className="flex-1 px-3">
        <View ref={cardSlot} collapsable={false} className="flex-1">
          {switchedOff ? (
            <CeoModeOff onLeave={leave} />
          ) : line === null ? (
            <CeoLineLoading error={view.error} />
          ) : current === null || currentKey === null || allows === null ? (
            line.checking?.length ? (
              <AppText className="text-center text-foreground-muted">{gt`I’ll bring the card back when it’s ready.`}</AppText>
            ) : (
              <CeoEmptyLine working={line.working} summary={ceoSessionSummary(session)} />
            )
          ) : (
            <CeoSwipeCard
              // Each action draws the top card afresh, so a card back on top after one starts centered.
              key={`${currentKey}:${session.acts}`}
              settleLabel={settleLabel}
              canSettle={allows.settle}
              canSnooze={allows.snooze}
              canSkip={canAct}
              onRelease={(direction) => onSwipeRelease(current, direction)}
              onSwipe={(direction) => onSwipe(current, direction)}
            >
              {isCeoFactoryCard(current) ? (
                <CeoFactoryCardContent
                  card={current}
                  disabled={!canAct}
                  onChoice={(choice) => void runAction(current, choice.action, "tap")}
                />
              ) : (
                <CeoCardContent
                  card={current}
                  disabled={!canAct}
                  onRefresh={() => void runAction(current, { kind: "refresh" }, "tap")}
                  onAskThread={
                    allows.reply && (!current.question || current.question.answeredBy === "message")
                      ? (text) => setReply({ cardKey: currentKey, text })
                      : undefined
                  }
                  onChoice={(choice) => void runAction(current, choice.action, "tap")}
                />
              )}
            </CeoSwipeCard>
          )}
        </View>
      </View>
      {line?.checking?.length ? (
        <AppText
          className="px-4 py-1 text-foreground-muted"
          textRole="footnote"
          numberOfLines={1}
          accessibilityLiveRegion="polite"
        >{gt`Checking ${{ title: line.checking.join(", ") }}…`}</AppText>
      ) : null}
      {mode === "text" || switchedOff || keyboardVisible ? null : (
        <CeoVoicePanel
          view={voiceView}
          problem={voice.problem}
          route={voice.route}
          echoCancellation={voice.echoCancellation}
          muted={mode === "readAloud"}
          paused={voice.paused}
          voiceCardTitle={voiceCardTitle}
          notes={line?.notes ?? []}
          undoableIds={new Set(undoable.map((action) => action.actionId))}
          undoneIds={voiceUndone}
          onUndo={(actionId) => void undoAction(actionId)}
          onToggleMic={() => changeMode(mode === "readAloud" ? "voice" : "readAloud")}
          onWake={voice.wake}
          onRetry={voice.retry}
          onResume={voice.resume}
        />
      )}
      {voiceStopped === null || switchedOff ? null : (
        <AppText
          textRole="footnote"
          className="px-4 pb-1 text-center text-foreground-muted"
          accessibilityLiveRegion="polite"
        >
          {voiceStopped}
        </AppText>
      )}
      {line === null ||
      !stripShown ||
      (!toasts.length && !session.flash && !line.notes.length) ? null : (
        <CeoStatusStrip
          environmentId={props.environmentId}
          lineAsOf={line.asOf}
          toasts={toasts}
          note={line.notes[line.notes.length - 1] ?? null}
          flash={session.flash === null ? null : { flash: session.flash, key: session.flashCount }}
          onUndo={(actionId) => void undoAction(actionId)}
          onFlashDismiss={() => dispatch({ type: "flashSeen" })}
        />
      )}
      {current === null || allows === null || switchedOff ? null : (
        <View className="bg-screen">
          {replying ? (
            <CeoReplyComposer
              value={reply.text}
              answersQuestion={isCeoFactoryCard(current) || current.question !== null}
              placeholder={
                !isCeoFactoryCard(current)
                  ? undefined
                  : current.kind === "split_approval"
                    ? gt`What should the lead change in the split?`
                    : gt`Type your answer for the lead`
              }
              onChange={(text) => setReply({ cardKey: ceoCardKey(current), text })}
              onSend={sendReply}
              onCancel={() => setReply(null)}
            />
          ) : isCeoFactoryCard(current) || !canAct ? null : (
            <CeoAssistantComposer
              key={currentKey}
              onAsk={(question) => void runAction(current, { kind: "refresh", question }, "typed")}
            />
          )}
          <CeoFixedActions
            factory={isCeoFactoryCard(current)}
            opens={ceoCardOpens(current)}
            settleLabel={settleLabel}
            replying={replying}
            allows={allows}
            canAct={canAct}
            onSettle={() => void runAction(current, { kind: "settle" }, "tap")}
            onSnooze={() => void runAction(current, { kind: "snooze" }, "tap")}
            onSkip={() => void runAction(current, { kind: "skip" }, "tap")}
            onOpen={() => openThread(current)}
            onReply={() => setReply(replying ? null : { cardKey: ceoCardKey(current), text: "" })}
          />
          {canAct ? null : (
            <AppText textRole="footnote" className="px-4 pt-1 text-center text-foreground-muted">
              {gt`Only someone who can run agents on this machine can answer cards.`}
            </AppText>
          )}
        </View>
      )}
      <View style={{ height: keyboardVisible ? 8 : Math.max(insets.bottom, 12) }} />
    </KeyboardAvoidingView>
  );
}

function CeoLineLoading(props: { readonly error: string | null }) {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center gap-3 px-6">
      {props.error === null ? <AppActivityIndicator /> : null}
      <AppText textRole="body" className="text-center text-foreground-muted">
        {props.error === null
          ? gt`Loading the line`
          : gt`Could not load the line: ${{ error: props.error }}`}
      </AppText>
    </View>
  );
}

/** The line is empty: every stalled thread got an answer. The next card chimes in. */
function CeoEmptyLine(props: {
  readonly working: number;
  readonly summary: CeoSessionSummary | null;
}) {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center gap-3 px-8">
      <AppText textRole="display" className="text-center font-t3-bold tabular-nums">
        {props.working > 0
          ? gt`All ${{ count: String(props.working) }} working`
          : gt`Nothing waiting`}
      </AppText>
      <AppText textRole="body" className="text-center text-foreground-muted">
        {gt`The next card shows up here, with a chime, as soon as a thread needs you.`}
      </AppText>
      {props.summary === null ? null : (
        <AppText textRole="footnote" className="text-center text-foreground-secondary">
          <CeoSummaryText summary={props.summary} working={props.working} />
        </AppText>
      )}
    </View>
  );
}

function CeoModeOff(props: { readonly onLeave: () => void }) {
  const gt = useGT();
  return (
    <View className="flex-1 items-center justify-center gap-4 px-8">
      <AppText textRole="body" className="text-center text-foreground-muted">
        {gt`CTO mode was turned off on this machine.`}
      </AppText>
      <Button label={gt`Back to threads`} onPress={props.onLeave} />
    </View>
  );
}
