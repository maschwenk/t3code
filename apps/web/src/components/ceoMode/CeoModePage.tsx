import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { CeoVoiceView } from "@t3tools/client-runtime/ceo-voice";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type CeoAnyCard,
  CeoModeError,
  type EnvironmentId,
  isCeoFactoryCard,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, CrownIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { isElectron } from "../../env";
import { randomUUID } from "../../lib/utils";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { ceoMode, useCeoEnvironmentId, useCeoVoiceAvailable } from "../../state/ceoMode";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ThreadVisitWatermark, useRecordThreadVisit } from "../chat/ThreadVisitWatermark";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { armCeoChime, playCeoChime } from "./ceoChime";
import { type CeoCallOutcome, CeoCardView, useCeoShownCard } from "./CeoCardView";
import { ceoCardTitle } from "./ceoCard.logic";
import { CeoMotivatorsSlot } from "./CeoMotivatorsSlot";
import { createCeoSessionTally } from "./ceoSessionTally";
import { CeoThreadPane } from "./CeoThreadPane";
import { type CeoViewMode, ceoViewModesReady, useCeoViewMode } from "./ceoViewMode";
import { CeoVisitAfterDwell, useCeoVoiceActionVisit } from "./CeoVisitAfterDwell";
import { launchCardIntoFleet } from "./motivators/ceoFleetLaunch";
import { CeoVoicePanel, CeoVoiceStoppedNote } from "./voice/CeoVoicePanel";
import { useCeoVoice } from "./voice/useCeoVoice";

const isCeoModeError = Schema.is(CeoModeError);

/** CTO mode shows one decision at a time. */
export function CeoModePage() {
  const environmentId = useCeoEnvironmentId();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {environmentId === null ? (
        <CeoModeUnavailable />
      ) : (
        <CeoModeScreen key={environmentId} environmentId={environmentId} />
      )}
    </SidebarInset>
  );
}

function CeoModeHeader(props: { readonly children?: ReactNode }) {
  const gt = useGT();
  return (
    <WorkspacePageHeader electron={isElectron} className="relative border-b bg-background">
      {/* At phone width the count and the mode switch need the room; screen readers keep the title. */}
      <WorkspaceBreadcrumb
        ariaLabel={gt`CTO mode breadcrumb`}
        className={props.children === undefined ? "" : "max-sm:sr-only"}
      >
        <WorkspaceBreadcrumbItem current>
          <h1 className="truncate">
            <T>CTO mode</T>
          </h1>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {props.children}
    </WorkspacePageHeader>
  );
}

function CeoModeUnavailable() {
  const connected = useConnectedEnvironmentIds();
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <CeoModeHeader />
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <CrownIcon />
          </EmptyMedia>
          {connected.length === 0 ? (
            <>
              <EmptyTitle>
                <T>No environment connected</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  CTO mode shows up once this app is connected to the machine running your threads.
                </T>
              </EmptyDescription>
            </>
          ) : (
            <>
              <EmptyTitle>
                <T>CTO mode is off</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Turn it on in{" "}
                  <Link to="/settings/labs" className="underline underline-offset-2">
                    Settings → Labs
                  </Link>
                  .
                </T>
              </EmptyDescription>
            </>
          )}
        </EmptyHeader>
      </Empty>
    </div>
  );
}

function outcomeOf<A>(
  result: AtomCommandResult<A, unknown>,
  fallback: string,
  resolve: ReturnType<typeof useMessages>,
): CeoCallOutcome<A> {
  if (result._tag === "Success") return { kind: "answered", result: result.value };
  if (isAtomCommandInterrupted(result)) return { kind: "failed", message: fallback };
  return {
    kind: "failed",
    message: errorDisplayMessage(squashAtomCommandFailure(result), resolve) ?? fallback,
  };
}

function CeoModeScreen({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const live = useEnvironmentQuery(ceoMode.live({ environmentId, input: {} }));
  const canAct = useAtomValue(ceoMode.act.permissionAtom(environmentId));
  const act = useAtomCommand(ceoMode.act, { label: "CTO mode card action", reportFailure: false });
  const factoryAct = useAtomCommand(ceoMode.factoryAct, {
    label: "CTO mode factory card action",
    reportFailure: false,
  });
  const undo = useAtomCommand(ceoMode.undo, { label: "CTO mode undo", reportFailure: false });
  const voiceAvailable = useCeoVoiceAvailable(environmentId);
  const [viewMode, setViewMode] = useCeoViewMode(voiceAvailable);
  const recordVisit = useRecordThreadVisit();
  const visitOnVoiceAction = useCeoVoiceActionVisit(environmentId);
  const line = live.data?.line ?? null;
  const fleet = live.data?.fleet ?? null;
  const switchedOff = isCeoModeError(live.failure) && live.failure.reason === "disabled";
  // The card view is up: voice reads and acts only on cards the user can see.
  const showsCards = !switchedOff && !(live.error !== null && line === null);
  // Why voice went back to text (today's cap, not set up), until the user picks a mode again.
  const [voiceStopped, setVoiceStopped] = useState<CeoVoiceView | null>(null);
  const [tally] = useState(createCeoSessionTally);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the session tally's memory of cards current, so an action the voice reports after its card left the line still counts
  useEffect(() => tally.seeLine(line), [line, tally]);
  const voice = useCeoVoice({
    environmentId,
    on: viewMode !== "text" && showsCards,
    micWanted: viewMode === "voice",
    onMicFailed: () => setViewMode("read_aloud"),
    onTextFallback: (ended) => {
      setVoiceStopped(ended);
      setViewMode("text");
    },
    onAction: (action) => {
      tally.countVoice(action);
      visitOnVoiceAction(action);
    },
  });
  const voiceView = voice.view;
  // While voice is on, the screen shows the card it is on, so what is said acts on what is shown.
  const voiceCard = voiceView?.card ?? null;
  const shown = useCeoShownCard(
    line,
    voiceCard === null ? null : (voiceCard.askId ?? voiceCard.threadId),
  );
  const card = shown.card;
  const [showActivity, setShowActivity] = useState(false);
  // Keep the thread the user opened even if voice moves on while they are reading it.
  const [viewing, setViewing] = useState<{
    readonly threadId: ThreadId;
    readonly title: string;
  } | null>(null);
  const pickMode = (mode: CeoViewMode) => {
    setVoiceStopped(null);
    setViewMode(mode);
    if (mode !== "text" && showsCards) voice.startAudio();
  };

  const openThread = (target: { readonly threadId: ThreadId }) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, target.threadId)),
    });

  const failedAction = gt`The card action did not reach the machine.`;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" data-ceo-mode>
      <CeoModeHeader>
        {line === null ? null : (
          // At phone width the mode switch needs the room, so only the count of cards stays.
          <Button
            size="sm"
            variant="ghost-muted"
            className="min-w-0 shrink [-webkit-app-region:no-drag]"
            title={gt`Activity`}
            aria-expanded={showActivity}
            onClick={() => setShowActivity((visible) => !visible)}
          >
            <span className="truncate tabular-nums">
              {gt`${{ toGo: line.toGo }} to go`}
              <span className="max-sm:hidden">
                {" "}
                <span aria-hidden>·</span> {gt`${{ working: line.working }} working`}
              </span>
            </span>
            <ChevronDownIcon aria-hidden className={showActivity ? "rotate-180" : undefined} />
          </Button>
        )}
        <div className="min-w-0 flex-1" />
        <span className="shrink-0 [-webkit-app-region:no-drag]">
          <CeoModeSwitch
            mode={viewMode}
            ready={ceoViewModesReady(voiceAvailable)}
            onModeChange={pickMode}
          />
        </span>
      </CeoModeHeader>
      {showActivity ? <CeoMotivatorsSlot fleet={fleet} line={line} /> : null}
      {voiceStopped === null ? null : (
        <CeoVoiceStoppedNote ended={voiceStopped} onDismiss={() => setVoiceStopped(null)} />
      )}
      {!switchedOff && live.error !== null && line !== null ? (
        <div
          className="flex shrink-0 items-center gap-3 border-b px-4 py-2 text-sm text-destructive"
          role="alert"
        >
          <p className="min-w-0 flex-1">
            {gt`Lost touch with CTO mode, so this is the last line it sent: ${{ error: live.error }}`}
          </p>
          <Button size="xs" variant="outline" onClick={live.refresh}>
            <T>Reconnect</T>
          </Button>
        </div>
      ) : null}
      {switchedOff ? (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>CTO mode was turned off</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                Turn it back on in{" "}
                <Link to="/settings/labs" className="underline underline-offset-2">
                  Settings → Labs
                </Link>
                .
              </T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : live.error !== null && line === null ? (
        <p className="p-6 text-sm text-destructive" role="alert">
          {live.error}
        </p>
      ) : (
        <section
          aria-label={gt`Card`}
          className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col"
        >
          {card === null || isCeoFactoryCard(card) || viewing !== null ? null : (
            <CeoVisitAfterDwell threadId={card.threadId}>
              <ThreadVisitWatermark threadRef={scopeThreadRef(environmentId, card.threadId)} />
            </CeoVisitAfterDwell>
          )}
          {viewing === null ? null : (
            <CeoThreadPane
              title={viewing.title}
              threadRef={scopeThreadRef(environmentId, viewing.threadId)}
              onOpenFull={() => openThread(viewing)}
              onClose={() => setViewing(null)}
            />
          )}
          <CeoCardView
            line={line}
            shown={shown}
            keybindings={keybindings}
            canAct={canAct}
            act={async (target, action, via) =>
              outcomeOf(
                await act({
                  environmentId,
                  input: {
                    threadId: target.threadId,
                    briefKey: target.briefKey,
                    action,
                    via,
                    source: "web",
                    clientActionId: randomUUID(),
                  },
                }),
                failedAction,
                resolve,
              )
            }
            actFactory={async (target, action, via) =>
              outcomeOf(
                await factoryAct({
                  environmentId,
                  input: {
                    askId: target.askId,
                    cardKey: target.cardKey,
                    action,
                    via,
                    source: "web",
                    clientActionId: randomUUID(),
                  },
                }),
                failedAction,
                resolve,
              )
            }
            undo={async (actionId) =>
              outcomeOf(
                await undo({ environmentId, input: { actionId } }),
                gt`The undo did not reach the machine.`,
                resolve,
              )
            }
            onOpenThread={(target: CeoAnyCard) =>
              setViewing({
                threadId: isCeoFactoryCard(target) ? target.leadThreadId : target.threadId,
                title: ceoCardTitle(target),
              })
            }
            onWorkStarted={launchCardIntoFleet}
            onAnswered={(target) => recordVisit(scopeThreadRef(environmentId, target.threadId))}
            onGesture={() => {
              armCeoChime();
              voice.unlock();
            }}
            onEngage={voice.wake}
            chime={playCeoChime}
            onMicToggle={
              viewMode === "text"
                ? undefined
                : () => pickMode(viewMode === "voice" ? "read_aloud" : "voice")
            }
            voiceActions={voiceView?.actions}
            tally={tally}
          />
          {viewMode === "text" ? null : (
            <div className="max-h-[40%] shrink-0 overflow-y-auto border-t">
              <CeoVoicePanel
                view={voiceView}
                paused={voice.paused}
                unheard={voice.unheard}
                micWanted={viewMode === "voice"}
                micProblem={voice.micProblem}
                keybindings={keybindings}
                onMicToggle={() => pickMode(viewMode === "voice" ? "read_aloud" : "voice")}
                onTyped={voice.typed}
                onUnlock={voice.unlock}
                onResume={voice.resume}
                onRetry={voice.retry}
              />
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function CeoModeSwitch(props: {
  readonly mode: CeoViewMode;
  readonly ready: ReadonlySet<CeoViewMode>;
  readonly onModeChange: (mode: CeoViewMode) => void;
}) {
  const gt = useGT();
  const modes = [
    { value: "text", label: gt({ context: "CTO mode: answer by tapping and typing" })`Text` },
    { value: "read_aloud", label: gt`Read aloud` },
    { value: "voice", label: gt({ context: "CTO mode: talk and listen" })`Voice` },
  ] as const;
  // Hidden where the machine cannot relay voice: one choice is no choice.
  if (props.ready.size < 2) return null;
  return (
    <ToggleGroup
      aria-label={gt`How CTO mode talks to you`}
      variant="segmented"
      value={[props.mode]}
      onValueChange={(next) => {
        const picked = modes.find((mode) => mode.value === next[0]);
        if (picked !== undefined && props.ready.has(picked.value)) {
          props.onModeChange(picked.value);
        }
      }}
      // After a mouse click, hand the keys back to the card: a focused switch would take Space,
      // the mic key. A click from the keyboard (detail 0) keeps focus where it is.
      onClick={(event) => {
        if (event.detail > 0 && event.target instanceof HTMLElement) {
          event.target.closest("button")?.blur();
        }
      }}
    >
      {modes.map((mode) => {
        const ready = props.ready.has(mode.value);
        return (
          <Toggle
            key={mode.value}
            value={mode.value}
            disabled={!ready}
            title={
              ready ? mode.label : gt`${{ mode: mode.label }} needs a newer version on this machine`
            }
          >
            {mode.label}
          </Toggle>
        );
      })}
    </ToggleGroup>
  );
}
