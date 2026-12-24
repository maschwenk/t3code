import type {
  CeoVoiceBubble,
  CeoVoiceFailureReason,
  CeoVoiceView,
} from "@t3tools/client-runtime/ceo-voice";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { MicIcon, MicOffIcon, SendIcon } from "lucide-react";
import { useState } from "react";

import { shortcutLabelForCommand } from "../../../keybindings";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Kbd } from "../../ui/kbd";
import { ceoVoiceBubbleParts, type CeoVoiceUnheard } from "./ceoVoiceHeard";
import type { CeoMicProblem } from "./ceoVoiceMic";

// The card itself has the full text: a short look back keeps the card and its keys in view.
const BUBBLES_SHOWN = 3;

/**
 * Voice and read-aloud above the card: where the voice is (connecting, live, asleep, paused,
 * ended), the mic switch, what was said, a box to type to it, and today's spend against the cap.
 */
export function CeoVoicePanel(props: {
  readonly view: CeoVoiceView | null;
  readonly paused: boolean;
  readonly unheard: CeoVoiceUnheard;
  readonly micWanted: boolean;
  readonly micProblem: CeoMicProblem | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onMicToggle: () => void;
  readonly onTyped: (text: string) => void;
  /** A click on the panel: lets the browser start audio. */
  readonly onUnlock: () => void;
  readonly onResume: () => void;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const { view } = props;
  const ended = view?.phase === "ended" && !view.textFallback ? view : null;
  // Paused or ended, nothing listens or answers: no live mic to show, and typing would go nowhere.
  const stopped = props.paused || ended !== null;
  const [draft, setDraft] = useState("");
  const micKey = shortcutLabelForCommand(props.keybindings, "ceo.mic", {
    context: { ceoModeOpen: true },
  });
  const bubbles = view?.bubbles.filter((bubble) => bubble.text.trim() !== "") ?? [];
  const send = () => {
    const text = draft.trim();
    if (text === "" || stopped) return;
    props.onTyped(text);
    setDraft("");
  };

  return (
    <section
      aria-label={gt`Voice`}
      className="flex shrink-0 flex-col gap-3 border-b px-4 py-3"
      data-ceo-voice-panel
      data-ceo-voice-phase={props.paused ? "paused" : (view?.phase ?? "starting")}
      onPointerDown={props.onUnlock}
    >
      <div className="flex min-w-0 items-center gap-2">
        <CeoVoiceStateLine view={view} paused={props.paused} micWanted={props.micWanted} />
        <div className="min-w-0 flex-1" />
        {props.paused ? (
          <Button size="xs" variant="outline" onClick={props.onResume} data-ceo-voice-resume>
            <T>Resume</T>
          </Button>
        ) : null}
        {ended === null ? null : (
          <Button size="xs" variant="outline" onClick={props.onRetry} data-ceo-voice-retry>
            <T>Try again</T>
          </Button>
        )}
        {stopped ? null : (
          <Button
            size="xs"
            variant={props.micWanted ? "default" : "outline"}
            aria-pressed={props.micWanted}
            aria-keyshortcuts={micKey ?? undefined}
            onClick={props.onMicToggle}
            data-ceo-voice-mic
          >
            {props.micWanted ? <MicIcon /> : <MicOffIcon />}
            {props.micWanted ? <T>Mic on</T> : <T>Mic off</T>}
            {micKey === null ? null : <Kbd aria-hidden>{micKey}</Kbd>}
          </Button>
        )}
      </div>
      {props.micProblem === null ? null : (
        <p className="text-xs text-destructive-foreground" role="alert">
          <CeoMicProblemText problem={props.micProblem} />
        </p>
      )}
      {view?.note ? (
        <p className="text-xs text-muted-foreground" data-ceo-voice-note>
          {view.note}
        </p>
      ) : null}
      {ended === null ? null : (
        <p className="text-xs text-muted-foreground" role="alert" data-ceo-voice-ended>
          <CeoVoiceEndedText reason={ended.failure?.reason ?? null} />
        </p>
      )}
      {bubbles.length === 0 ? null : (
        <ol
          aria-label={gt`What was said`}
          aria-live="polite"
          className="m-0 flex list-none flex-col gap-1.5 p-0"
          data-ceo-voice-transcript
        >
          {bubbles.slice(-BUBBLES_SHOWN).map((bubble) => (
            <CeoVoiceBubbleRow
              key={`${bubble.speaker}:${bubble.turn}`}
              bubble={bubble}
              unheard={props.unheard.get(bubble.turn)}
            />
          ))}
        </ol>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <Input
          size="sm"
          value={draft}
          disabled={stopped}
          aria-label={gt`Type to the voice`}
          placeholder={gt`Type to the voice, such as "go with option two"`}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <Button
          type="submit"
          size="icon-xs"
          variant="ghost"
          disabled={stopped || draft.trim() === ""}
          aria-label={gt`Send to the voice`}
        >
          <SendIcon />
        </Button>
      </form>
      {view?.usage == null ? null : (
        <p className="text-xs text-muted-foreground tabular-nums" data-ceo-voice-usage>
          {gt`Voice today: ${{ spent: formatUsd(view.usage.todayUsd) }} of ${{ cap: formatUsd(view.usage.capUsd) }}`}
        </p>
      )}
    </section>
  );
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const formatUsd = (amount: number) => usd.format(amount);

function CeoVoiceStateLine(props: {
  readonly view: CeoVoiceView | null;
  readonly paused: boolean;
  readonly micWanted: boolean;
}) {
  const gt = useGT();
  const view = props.view;
  const phase = props.paused ? "paused" : (view?.phase ?? "starting");
  const dot =
    phase === "live"
      ? "bg-success"
      : phase === "asleep" || phase === "paused"
        ? "bg-muted-foreground/50"
        : phase === "capped" || phase === "ended"
          ? "bg-destructive"
          : "bg-warning animate-pulse";
  const label = (() => {
    if (view?.reconnecting) return gt`Reconnecting…`;
    switch (phase) {
      case "paused":
        return gt`Paused while this window was hidden`;
      case "starting":
      case "connecting":
        return gt`Connecting…`;
      case "live":
        if (view?.playing) return gt`Live · speaking`;
        if (view?.working) return gt`Live · working on it`;
        if (view?.userSpeaking) return gt`Live · hearing you`;
        return props.micWanted ? gt`Live · listening` : gt`Live · reading aloud, mic off`;
      case "asleep":
        return props.micWanted
          ? gt`Asleep · talk or press a key to wake it`
          : gt`Asleep · press a key to wake it`;
      case "capped":
        return gt`Voice reached today's cap`;
      case "ended":
        return gt`Voice stopped`;
    }
  })();
  return (
    <p
      className="flex min-w-0 items-center gap-2 text-sm text-foreground"
      role="status"
      data-ceo-voice-state={phase}
    >
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dot)} />
      <span className="truncate">{label}</span>
    </p>
  );
}

function CeoVoiceBubbleRow({
  bubble,
  unheard,
}: {
  readonly bubble: CeoVoiceBubble;
  /** What never played: the user talked over it. */
  readonly unheard: ReadonlyArray<readonly [number, number]> | undefined;
}) {
  const gt = useGT();
  const user = bubble.speaker === "user";
  return (
    <li
      className={cn(
        "max-w-[85%] rounded-lg px-2.5 py-1.5 text-sm",
        user ? "self-end bg-primary/10 text-foreground" : "self-start bg-muted text-foreground/90",
      )}
      data-ceo-voice-bubble={bubble.speaker}
    >
      <span className="line-clamp-3">
        <span className="sr-only">{user ? gt`You said:` : gt`Voice said:`} </span>
        {ceoVoiceBubbleParts(bubble.text, unheard).map((part) =>
          part.heard ? (
            <span key={part.start}>{part.text}</span>
          ) : (
            <span key={part.start} className="text-muted-foreground/60" data-ceo-voice-unheard>
              <span className="sr-only">{gt`Not heard:`} </span>
              {part.text}
            </span>
          ),
        )}
        {bubble.via === "typed" ? (
          <span className="ms-1 text-xs text-muted-foreground">
            <T context="a request the user typed rather than spoke">(typed)</T>
          </span>
        ) : null}
      </span>
    </li>
  );
}

/** Why a voice session ended that the machine did not end for the day. */
function CeoVoiceEndedText({ reason }: { readonly reason: CeoVoiceFailureReason | null }) {
  switch (reason) {
    case "unavailable":
      return <T>Voice can't reach the realtime voice endpoint right now.</T>;
    case "lost":
      return <T>Voice lost its connection to this machine.</T>;
    default:
      return <T>The machine ended this voice session.</T>;
  }
}

function CeoMicProblemText({ problem }: { readonly problem: CeoMicProblem }) {
  switch (problem) {
    case "denied":
      return (
        <T>
          The microphone is blocked, so voice reads aloud. Allow it for this app, then turn the mic
          on.
        </T>
      );
    case "no_device":
      return <T>No microphone found, so voice reads aloud. Plug one in, then turn the mic on.</T>;
    case "failed":
      return <T>The microphone stopped working, so voice reads aloud. Turn the mic on to retry.</T>;
  }
}

/** Why the page went back to text: today's cap, no endpoint set up, CTO mode switched off. */
export function CeoVoiceStoppedNote(props: {
  readonly ended: CeoVoiceView;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const { ended } = props;
  const reason = ended.phase === "capped" ? "capped" : (ended.failure?.reason ?? null);
  const text = (() => {
    switch (reason) {
      case "capped":
        // No amount: the cap that stopped it can be newer than the last spend report.
        return gt`Voice reached today's spending cap, so CTO mode is back to text until tomorrow.`;
      case "not_configured":
        return gt`Voice isn't set up on this machine yet: it needs a realtime voice endpoint and an API key.`;
      case "disabled":
        return gt`CTO mode was switched off on this machine.`;
      case "unauthorized":
        return gt`This connection isn't allowed to use voice.`;
      default:
        return gt`Voice stopped, so CTO mode is back to text.`;
    }
  })();
  return (
    <div
      className="flex shrink-0 items-center gap-3 border-b px-4 py-2 text-sm text-muted-foreground"
      role="status"
      data-ceo-voice-stopped={reason ?? "stopped"}
    >
      <p className="min-w-0 flex-1">
        {text}
        {reason === "not_configured" ? (
          <>
            {" "}
            <Link to="/settings/labs" className="underline underline-offset-2">
              <T>Open Settings → Labs</T>
            </Link>
          </>
        ) : null}
      </p>
      <Button size="xs" variant="ghost" onClick={props.onDismiss}>
        <T>Dismiss</T>
      </Button>
    </div>
  );
}
