import type { CeoVoiceAction } from "@t3tools/client-runtime/ceo-voice";
import {
  CEO_QUESTION_UNREAD_REASON,
  type CeoActResult,
  type CeoBriefState,
  type CeoCard,
  type CeoCardAction,
  type CeoFactoryAction,
  type CeoFactoryCard,
  type CeoLine,
  type CeoPendingQuestion,
  type CeoUndoResult,
  EnvironmentId,
  FactoryAskId,
  FactoryProjectId,
  isCeoFactoryCard,
  ProjectId,
  RunId,
  RuntimeRequestId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { createWorkspaceFocusController, workspaceAreaProps } from "../../lib/workspaceFocus";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { ThreadVisitWatermark, useRecordThreadVisit } from "../chat/ThreadVisitWatermark";
import {
  CEO_TYPING_PAUSE_MS,
  type CeoActVia,
  type CeoCallOutcome,
  CeoCardView,
  type CeoWorkStarted,
  useCeoShownCard,
} from "./CeoCardView";
import { CeoThreadPane } from "./CeoThreadPane";
import { type CeoSessionTallyStore, createCeoSessionTally } from "./ceoSessionTally";
import {
  CEO_VISIT_DWELL_MS,
  CeoVisitAfterDwell,
  useCeoVoiceActionVisit,
} from "./CeoVisitAfterDwell";

const mocks = vi.hoisted(() => ({
  visitRun: vi.fn<
    (
      registry: unknown,
      call: {
        readonly environmentId: string;
        readonly input: { readonly threadId: string; readonly visitedAt: string };
      },
    ) => Effect.Effect<void>
  >(),
}));

// The thread's shell and the server's visit call, so a test sees what a visit would change.
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: ScopedThreadRef) => shellAtom(shellKey(ref))) as never,
    },
    threadEnvironment: {
      ...actual.threadEnvironment,
      visit: { label: "visit", run: mocks.visitRun } as never,
    },
  };
});

interface VisitedShell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt: string;
  readonly latestRun: { readonly completedAt: string };
}

const shellKey = (ref: { readonly environmentId: string; readonly threadId: string }) =>
  `${ref.environmentId}:${ref.threadId}`;
// Kept alive so a shell set before its tracker mounts is still there when it does.
const shellAtom = Atom.family((_key: string) =>
  Atom.make<VisitedShell | null>(null).pipe(Atom.keepAlive),
);

const AS_OF = "2026-12-11T15:00:00.000Z";
/** Five seconds after `AS_OF`: the end of an undo window opened then. */
const COMMITS_AT = "2026-12-11T15:00:05.000Z";

function readyBrief(
  threadId: string,
  headline: string,
  labels: ReadonlyArray<string>,
): CeoBriefState {
  return {
    status: "ready",
    brief: {
      verdict: "decide",
      confidence: "high",
      headline,
      needs: "Pick how to finish it.",
      pendingQuestion: null,
      options: labels.map((label) => ({
        label,
        messageToThread: `${label}, please.`,
        after: "keep",
        snoozeUntil: null,
        outsideEffect: null,
      })),
      recommended: 0,
      spokenText: headline,
      snoozeUntil: null,
      wakeReason: null,
      looseEnds: [],
      factsDigest: "",
      unverified: [],
      threadId: ThreadId.make(threadId),
      briefKey: `${threadId}-key`,
      fromRunId: RunId.make(`${threadId}-run`),
      writtenAt: AS_OF,
      writer: { kind: "agent", modelSelection: null, durationMs: 1_000 },
    },
  };
}

function card(
  threadId: string,
  title: string,
  options: {
    readonly reason?: CeoCard["reason"];
    readonly brief?: CeoBriefState;
    readonly question?: CeoPendingQuestion | null;
    readonly questionUnread?: boolean;
    readonly skipped?: boolean;
  } = {},
): CeoCard {
  return {
    threadId: ThreadId.make(threadId),
    projectId: ProjectId.make("project-demo"),
    title,
    reason: options.reason ?? "finished",
    since: AS_OF,
    runId: RunId.make(`${threadId}-run`),
    briefKey: `${threadId}-key`,
    skipped: options.skipped ?? false,
    question: options.question ?? null,
    questionUnread: options.questionUnread ?? false,
    brief: options.brief ?? { status: "queued" },
  };
}

function line(cards: ReadonlyArray<CeoCard>, extra: Partial<CeoLine> = {}): CeoLine {
  return {
    asOf: AS_OF,
    cards,
    toGo: cards.length,
    working: 18,
    pending: [],
    notes: [],
    ...extra,
  };
}

const summaryOf = (action: CeoCardAction) =>
  action.kind === "settle" ? "Settled" : action.kind === "snooze" ? "Snoozed to 8 AM" : "Sent";

/**
 * Why the machine turns an action down, by its rules for a thread waiting on an answer: a question
 * not read yet or an approval is answered only in the thread, a waiting question settles only once
 * the next message answers it, and text reaches a question only where it takes typed answers.
 */
function refusalOf(target: CeoCard, action: CeoCardAction): string | null {
  if (action.kind === "skip" || action.kind === "open" || action.kind === "refresh") return null;
  if (target.questionUnread) return CEO_QUESTION_UNREAD_REASON;
  const question = target.question;
  if (question?.kind === "approval") return "Approvals are answered in the thread.";
  const settleRefusal =
    question !== null && question.answeredBy !== "message"
      ? "It is waiting on your answer and can't be settled until it has one."
      : null;
  const sendRefusal =
    question === null || question.answeredBy === "message"
      ? null
      : question.answeredBy === "thread"
        ? "This question can only be answered in the thread."
        : !question.acceptsTypedAnswer || question.questionId === null
          ? "This question takes one of its choices."
          : null;
  switch (action.kind) {
    case "settle":
      return settleRefusal;
    case "snooze":
      return null;
    case "reply":
      return sendRefusal;
    case "choice":
      return question?.answeredBy === "card" &&
        question.questionId !== null &&
        question.choices[action.index] !== undefined
        ? null
        : "That choice is not on this card.";
    case "option": {
      const option =
        target.brief.status === "ready" ? target.brief.brief.options[action.index] : undefined;
      if (option === undefined) return "The card has no such option.";
      if ((option.messageToThread?.trim() ?? "") !== "") return sendRefusal;
      return option.after === "settle" ? settleRefusal : null;
    }
  }
}

/**
 * Stands in for the machine's CTO mode: answers card calls the way the server does (an answered
 * card leaves the line during its undo window, a skip goes to the back, what the thread cannot
 * take is turned down) and lets a test push the line another device or a finished thread would
 * produce.
 */
class FakeCeoServer {
  private current: CeoLine | null;
  private readonly listeners = new Set<() => void>();
  private readonly held = new Map<string, CeoCard>();
  private nextAction = 1;
  private undosWait: Promise<void> | null = null;
  readonly acts: Array<{ threadId: string; action: CeoCardAction; via: CeoActVia }> = [];
  readonly factoryActs: Array<{ askId: string; action: CeoFactoryAction; via: CeoActVia }> = [];
  /** What the machine turned down; the card should never offer any of it. */
  readonly refusals: Array<string> = [];
  readonly undos: Array<string> = [];

  constructor(initial: CeoLine | null) {
    this.current = initial;
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getLine = () => this.current;

  push(next: CeoLine) {
    this.current = next;
    for (const listener of this.listeners) listener();
  }

  private change(update: (line: CeoLine) => Partial<CeoLine>) {
    const now = this.current;
    if (now === null) throw new Error("no line yet");
    const next = { ...now, ...update(now) };
    this.push({ ...next, toGo: next.cards.length + (next.factory?.length ?? 0) });
  }

  readonly act = async (
    target: CeoCard,
    action: CeoCardAction,
    via: CeoActVia,
  ): Promise<CeoCallOutcome<CeoActResult>> => {
    this.acts.push({ threadId: target.threadId, action, via });
    const refusal = refusalOf(target, action);
    if (refusal !== null) {
      this.refusals.push(refusal);
      return { kind: "answered", result: { outcome: "stale", reason: refusal } };
    }
    if (action.kind === "open") return { kind: "answered", result: { outcome: "done" } };
    if (action.kind === "refresh") {
      this.change((now) => ({
        cards: now.cards.filter((entry) => entry.threadId !== target.threadId),
        checking: [target.title],
      }));
      return { kind: "answered", result: { outcome: "done" } };
    }
    if (action.kind === "skip") {
      this.change((now) => ({
        cards: [
          ...now.cards.filter((entry) => entry.threadId !== target.threadId),
          { ...target, skipped: true },
        ],
      }));
      return { kind: "answered", result: { outcome: "done" } };
    }
    const actionId = `action-${this.nextAction++}`;
    const summary = summaryOf(action);
    const commitsAt = COMMITS_AT;
    this.held.set(actionId, target);
    this.change((now) => ({
      cards: now.cards.filter((entry) => entry.threadId !== target.threadId),
      pending: [
        ...now.pending,
        { actionId, threadId: target.threadId, title: target.title, summary, commitsAt },
      ],
    }));
    return { kind: "answered", result: { outcome: "pending", actionId, commitsAt, summary } };
  };

  /** A factory answer leaves the line for its undo window; a skip goes to the back. */
  readonly actFactory = async (
    target: CeoFactoryCard,
    action: CeoFactoryAction,
    via: CeoActVia,
  ): Promise<CeoCallOutcome<CeoActResult>> => {
    this.factoryActs.push({ askId: target.askId, action, via });
    const others = (this.current?.factory ?? []).filter((entry) => entry.askId !== target.askId);
    if (action.kind === "skip") {
      this.change((now) => ({
        factory: [
          ...others,
          { ...target, skipped: true, position: now.cards.length + others.length },
        ],
      }));
      return { kind: "answered", result: { outcome: "done" } };
    }
    const actionId = `action-${this.nextAction++}`;
    const summary = action.kind === "option" ? action.key : action.text;
    this.change((now) => ({
      factory: others,
      pending: [
        ...now.pending,
        {
          actionId,
          threadId: target.leadThreadId,
          askId: target.askId,
          title: target.projectTitle,
          summary,
          commitsAt: COMMITS_AT,
        },
      ],
    }));
    return {
      kind: "answered",
      result: { outcome: "pending", actionId, commitsAt: COMMITS_AT, summary },
    };
  };

  readonly undo = async (actionId: string): Promise<CeoCallOutcome<CeoUndoResult>> => {
    this.undos.push(actionId);
    if (this.undosWait !== null) await this.undosWait;
    const tooLate = (): CeoCallOutcome<CeoUndoResult> => ({
      kind: "answered",
      result: { outcome: "too_late" },
    });
    if (this.current?.pending.some((entry) => entry.actionId === actionId) !== true) {
      return tooLate();
    }
    if (!this.held.has(actionId)) {
      // Another device's action; the machine takes the undo and the card comes back from there.
      this.change((now) => ({
        pending: now.pending.filter((entry) => entry.actionId !== actionId),
      }));
      return { kind: "answered", result: { outcome: "undone" } };
    }
    const returned = this.held.get(actionId);
    this.held.delete(actionId);
    // Where it lands depends on the rest of the line; last is the case that needs care.
    this.change((now) => ({
      cards: returned === undefined ? now.cards : [...now.cards, returned],
      pending: now.pending.filter((entry) => entry.actionId !== actionId),
    }));
    return { kind: "answered", result: { outcome: "undone" } };
  };

  /** Holds undo calls on their way until the returned function lets them through. */
  holdUndos(): () => void {
    let release = () => {};
    this.undosWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.undosWait = null;
      release();
    };
  }

  /** The factory's cards change, as when an ask or its project moves on. */
  setFactory(factory: ReadonlyArray<CeoFactoryCard>) {
    this.change(() => ({ factory: [...factory] }));
  }

  /** A thread finishes and its card goes in front. */
  arrive(arrived: CeoCard) {
    this.change((now) => ({ cards: [arrived, ...now.cards] }));
  }

  /** A thread starts running on its own, such as from another device, and leaves the line. */
  leave(threadId: string) {
    this.change((now) => ({ cards: now.cards.filter((entry) => entry.threadId !== threadId) }));
  }

  /** The undo window ends: the action is sent and leaves a note. */
  commit(actionId: string) {
    this.held.delete(actionId);
    this.change((now) => {
      const action = now.pending.find((entry) => entry.actionId === actionId);
      if (action === undefined) throw new Error(`no pending ${actionId}`);
      return {
        pending: now.pending.filter((entry) => entry.actionId !== actionId),
        notes: [
          ...now.notes,
          {
            id: `note-${actionId}`,
            at: AS_OF,
            threadId: action.threadId,
            title: action.title,
            kind: "sent",
            text: `${action.title}: ${action.summary}`,
          },
        ],
      };
    });
  }
}

function Harness(props: {
  readonly server: FakeCeoServer;
  readonly voiceActions?: ReadonlyArray<CeoVoiceAction>;
  readonly chime?: () => void;
  readonly onOpenThread?: (card: CeoCard) => void;
  /** Open on a factory card, which shows its project's lead thread. */
  readonly onOpenLead?: (card: CeoFactoryCard) => void;
  readonly onWorkStarted?: (started: CeoWorkStarted) => void;
  /** Voice is on: Space is the mic. */
  readonly onMicToggle?: () => void;
  /** The voice waking for the user's return to the cards. */
  readonly onEngage?: () => void;
  /** A control off the card, such as the mode switch's Text button. */
  readonly offCard?: () => void;
  readonly tally?: CeoSessionTallyStore;
  readonly onAnswered?: (card: CeoCard) => void;
  /** What the page shows beside the card on screen. */
  readonly renderBeside?: (card: CeoCard) => ReactNode;
}) {
  const current = useSyncExternalStore(props.server.subscribe, props.server.getLine);
  const shown = useCeoShownCard(current);
  return (
    <>
      {props.offCard === undefined ? null : (
        <button type="button" onClick={props.offCard}>
          Text
        </button>
      )}
      {shown.card === null || isCeoFactoryCard(shown.card)
        ? null
        : props.renderBeside?.(shown.card)}
      <CeoCardView
        line={current}
        shown={shown}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        canAct
        act={props.server.act}
        actFactory={props.server.actFactory}
        undo={props.server.undo}
        onOpenThread={(card) => {
          if (isCeoFactoryCard(card)) props.onOpenLead?.(card);
          else props.onOpenThread?.(card);
        }}
        onWorkStarted={props.onWorkStarted ?? (() => undefined)}
        onAnswered={props.onAnswered ?? (() => undefined)}
        onGesture={() => undefined}
        onEngage={props.onEngage}
        chime={props.chime ?? (() => undefined)}
        onMicToggle={props.onMicToggle}
        voiceActions={props.voiceActions}
        tally={props.tally}
      />
    </>
  );
}

const VISITS_ENVIRONMENT = EnvironmentId.make("environment-ceo-visits");
const visitRef = (threadId: string): ScopedThreadRef => ({
  environmentId: VISITS_ENVIRONMENT,
  threadId: ThreadId.make(threadId),
});

const LAST_VISIT = "2026-12-11T14:00:00.000Z";
const FINISHED = "2026-12-11T14:30:00.000Z";

/**
 * Threads whose runs finished after their last visit, so the sidebar marks them finished until a
 * visit, and a server that moves a thread's watermark to the visit, as its shell then shows.
 * Returns each thread's last visit, in order.
 */
function finishedThreads(ids: ReadonlyArray<string>): () => ReadonlyArray<string | undefined> {
  for (const id of ids) {
    appAtomRegistry.set(shellAtom(shellKey(visitRef(id))), {
      environmentId: VISITS_ENVIRONMENT,
      id: ThreadId.make(id),
      updatedAt: FINISHED,
      lastVisitedAt: LAST_VISIT,
      latestRun: { completedAt: FINISHED },
    });
  }
  mocks.visitRun.mockReset();
  mocks.visitRun.mockImplementation((_registry, call) =>
    Effect.sync(() => {
      const atom = shellAtom(
        shellKey({ environmentId: call.environmentId, threadId: call.input.threadId }),
      );
      const shell = appAtomRegistry.get(atom);
      if (shell !== null) {
        appAtomRegistry.set(atom, { ...shell, lastVisitedAt: call.input.visitedAt });
      }
    }),
  );
  return () =>
    ids.map((id) => appAtomRegistry.get(shellAtom(shellKey(visitRef(id))))?.lastVisitedAt);
}

/** CTO mode's page as far as visits go: the card's visit watermark, and answers recorded. */
function VisitingPage(props: { readonly server: FakeCeoServer }) {
  const recordVisit = useRecordThreadVisit();
  return (
    <Harness
      server={props.server}
      renderBeside={(shownCard) => (
        <CeoVisitAfterDwell threadId={shownCard.threadId}>
          <ThreadVisitWatermark threadRef={visitRef(shownCard.threadId)} />
        </CeoVisitAfterDwell>
      )}
      onAnswered={(target) => recordVisit(visitRef(target.threadId))}
    />
  );
}

const shownCardTitle = () =>
  page.getByRole("region", { name: "Current card" }).getByRole("heading");

/** The app's focus handling, including where focus goes when its control disappears. */
function workspaceFocus(): Disposable {
  const controller = createWorkspaceFocusController(document);
  return { [Symbol.dispose]: () => controller.dispose() };
}

describe("CeoCardView with voice on", () => {
  it("takes Space as the mic whatever button has focus, so a click's focus never acts on the next card", async () => {
    const server = new FakeCeoServer(
      line([
        card("thread-a", "Ship the login fix", {
          brief: readyBrief("thread-a", "The login fix passed.", ["Ship it", "Hold it"]),
        }),
        card("thread-b", "Fix the flaky checkout test", {
          brief: readyBrief("thread-b", "It read the clock twice.", ["Retry it", "Skip it"]),
        }),
      ]),
    );
    const micToggles = vi.fn<() => void>();
    await using screen = await render(<Harness server={server} onMicToggle={micToggles} />);

    await screen.getByRole("button", { name: /^Ship it/ }).click();
    await expect.element(shownCardTitle()).toHaveTextContent("Fix the flaky checkout test");
    await userEvent.keyboard(" ");
    expect(micToggles).toHaveBeenCalledOnce();
    await userEvent.keyboard("{Enter}");
    expect(server.acts.map((entry) => entry.threadId)).toEqual(["thread-a"]);

    // R opens the reply box; Escape puts focus back on Reply, where Space is still the mic.
    await userEvent.keyboard("r");
    const reply = screen.getByRole("textbox", { name: /Reply to Fix the flaky checkout test/ });
    await expect.element(reply).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toHaveFocus();
    await userEvent.keyboard(" ");
    expect(micToggles).toHaveBeenCalledTimes(2);
    await expect.element(reply).not.toBeInTheDocument();
  });

  it("wakes the voice on a plain key, but not on switching apps, a lone modifier, or typing a reply", async () => {
    const server = new FakeCeoServer(
      line([
        card("thread-a", "Ship the login fix", {
          brief: readyBrief("thread-a", "The login fix passed.", ["Ship it", "Hold it"]),
        }),
      ]),
    );
    const engaged = vi.fn<() => void>();
    await using screen = await render(
      <Harness server={server} onEngage={engaged} onMicToggle={() => undefined} />,
    );
    await expect.element(shownCardTitle()).toHaveTextContent("Ship the login fix");

    await userEvent.keyboard("{Meta>}{Tab}{/Meta}");
    await userEvent.keyboard("{Shift}");
    await userEvent.keyboard("{Escape}");
    expect(engaged).not.toHaveBeenCalled();

    await userEvent.keyboard("k");
    expect(engaged).toHaveBeenCalledOnce();
    await userEvent.keyboard("r");
    await expect
      .element(screen.getByRole("textbox", { name: /Reply to Ship the login fix/ }))
      .toHaveFocus();
    engaged.mockClear();
    await userEvent.keyboard("Looks good");
    expect(engaged).not.toHaveBeenCalled();
    expect(server.acts).toEqual([]);
  });

  it("leaves the voice asleep when the user leaves for the thread, and keys on a control off the card press that control", async () => {
    const server = new FakeCeoServer(
      line([
        card("thread-a", "Ship the login fix", {
          brief: readyBrief("thread-a", "The login fix passed.", ["Ship it", "Hold it"]),
        }),
      ]),
    );
    const engaged = vi.fn<() => void>();
    const micToggles = vi.fn<() => void>();
    const offCard = vi.fn<() => void>();
    const opened = vi.fn<(card: CeoCard) => void>();
    await using screen = await render(
      <Harness
        server={server}
        onEngage={engaged}
        onMicToggle={micToggles}
        offCard={offCard}
        onOpenThread={opened}
      />,
    );
    await expect.element(shownCardTitle()).toHaveTextContent("Ship the login fix");

    // Keyboard focus on the mode switch's Text button: Enter and Space press it, and only it.
    (screen.getByRole("button", { name: "Text", exact: true }).element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(offCard).toHaveBeenCalledTimes(2);
    expect(micToggles).not.toHaveBeenCalled();
    expect(engaged).not.toHaveBeenCalled();

    // O, or the View thread button, leaves for the thread and wakes nothing on the way out.
    await userEvent.keyboard("o");
    const viewThread = screen.getByRole("button", { name: /View thread/ });
    await expect.element(viewThread).toHaveAttribute("aria-haspopup", "dialog");
    await viewThread.click();
    expect(opened).toHaveBeenCalledTimes(2);
    expect(engaged).not.toHaveBeenCalled();

    // On the page itself, Space is the mic again.
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard(" ");
    expect(micToggles).toHaveBeenCalledOnce();
  });

  it("confirms a spoken pick only when that exact action is delivered", async () => {
    const acted = card("thread-a", "Ship the login fix", {
      brief: readyBrief("thread-a", "The login fix passed.", ["Ship it", "Hold it"]),
    });
    const server = new FakeCeoServer(line([acted]));
    const tally = createCeoSessionTally();
    tally.seeLine(server.getLine());
    const spoken: CeoVoiceAction = {
      key: "action-9:1",
      threadId: acted.threadId,
      title: acted.title,
      outcome: "pending",
      summary: "Ship it",
      actionId: "action-9",
      undoUntilMs: Date.parse(COMMITS_AT),
    };
    const pending = {
      actionId: "action-9",
      threadId: acted.threadId,
      title: acted.title,
      summary: "Ship it",
      commitsAt: COMMITS_AT,
    };
    const sent = {
      ...pending,
      id: "note-1",
      kind: "sent" as const,
      text: "Sent: Ship it",
      at: AS_OF,
    };
    const publish = async (next: CeoLine) =>
      act(() => {
        server.push(next);
        tally.seeLine(next);
      });
    tally.countVoice(spoken);
    await using screen = await render(
      <Harness server={server} tally={tally} voiceActions={[spoken]} />,
    );
    await publish(line([], { pending: [pending] }));
    await expect.element(screen.getByText("Sending in a moment")).toBeVisible();
    const done = screen.getByText("Voice did this");
    await expect.element(done).not.toBeInTheDocument();
    await publish(line([], { notes: [{ ...sent, actionId: "a-different-pick" }] }));
    await expect.element(screen.getByText("Check thread for delivery")).toBeVisible();
    await expect.element(done).not.toBeInTheDocument();
    expect(tally.getSnapshot().sent).toBe(0);
    await publish(line([], { notes: [sent] }));
    await expect.element(done).toBeVisible();
    await expect
      .element(screen.getByText("This session: 1 card, 1 sent, 0 settled, 0 snoozed"))
      .toBeVisible();
  });
});

describe("CeoCardView", () => {
  it("keeps the decision and its draft while the thread is open and ignores option keys until return", async () => {
    const target = card("thread-view", "Ship the login fix", {
      brief: readyBrief("thread-view", "The login fix passed.", ["Ship it", "Hold it"]),
    });
    const server = new FakeCeoServer(line([target]));
    function Decision() {
      const [viewing, setViewing] = useState<CeoCard | null>(null);
      return (
        <>
          <Harness server={server} onOpenThread={setViewing} />
          {viewing === null ? null : (
            <CeoThreadPane
              title={viewing.title}
              threadRef={visitRef(viewing.threadId)}
              onClose={() => setViewing(null)}
              onOpenFull={() => undefined}
            />
          )}
        </>
      );
    }

    await using screen = await render(
      <AppAtomRegistryProvider>
        <Decision />
      </AppAtomRegistryProvider>,
    );
    const thread = page.getByRole("dialog", { name: target.title });
    await expect.element(thread).not.toBeInTheDocument();
    const draft = screen.getByRole("textbox", { name: /Ask your assistant/ });
    await draft.fill("Check CI");
    await screen.getByRole("button", { name: "View thread" }).click();
    await expect.element(thread).toBeVisible();
    const back = thread.getByRole("button", { name: "Back to decision" });
    (back.element() as HTMLElement).focus();
    await userEvent.keyboard("1");
    await back.click();
    await expect.element(thread).not.toBeInTheDocument();
    await expect.element(draft).toHaveValue("Check CI");
    expect(server.acts).toEqual([
      { threadId: target.threadId, action: { kind: "open" }, via: "tap" },
    ]);
  });

  it("walks the line with keys: numbers answer, letters run the fixed actions, typing in the reply box stays text", async () => {
    const question: CeoPendingQuestion = {
      requestId: RuntimeRequestId.make("request-1"),
      kind: "question",
      text: "Which database should the demo app use?",
      questionId: "database",
      choices: [{ label: "SQLite" }, { label: "Postgres" }],
      acceptsTypedAnswer: true,
      answeredBy: "card",
    };
    const server = new FakeCeoServer(
      line([
        card("thread-a", "Add dark mode to the demo app", {
          brief: readyBrief("thread-a", "Dark mode works on every page.", [
            "Merge the pull request",
            "Add a toggle first",
          ]),
        }),
        card("thread-b", "Pick a database for the demo app", {
          reason: "waiting",
          question,
          brief: { status: "writing", startedAt: AS_OF },
        }),
        card("thread-c", "Clean up old feature flags", {
          reason: "settled_too_early",
          brief: { status: "failed", message: "The writer timed out.", at: AS_OF },
        }),
      ]),
    );
    const onOpenThread = vi.fn<(card: CeoCard) => void>();
    const onWorkStarted = vi.fn<(started: CeoWorkStarted) => void>();
    await using screen = await render(
      <Harness server={server} onOpenThread={onOpenThread} onWorkStarted={onWorkStarted} />,
    );

    await expect.element(shownCardTitle()).toHaveTextContent("Add dark mode to the demo app");
    await userEvent.keyboard("1");
    await expect.element(shownCardTitle()).toHaveTextContent("Pick a database for the demo app");
    expect(server.acts).toEqual([
      { threadId: "thread-a", action: { kind: "option", index: 0 }, via: "key" },
    ]);

    // Its brief is still being written: the question's own choices and the fixed actions work.
    await expect.element(screen.getByText(/Writing this card/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Postgres/ })).toBeVisible();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(shownCardTitle()).toHaveTextContent("Clean up old feature flags");
    expect(server.acts.at(-1)).toEqual({
      threadId: "thread-b",
      action: { kind: "skip" },
      via: "key",
    });

    await expect
      .element(screen.getByText(/Could not write this card: The writer timed out\./))
      .toBeVisible();
    await userEvent.keyboard("r");
    const reply = screen.getByRole("textbox", { name: /Reply to Clean up old feature flags/ });
    await expect.element(reply).toHaveFocus();
    await userEvent.keyboard("sz1");
    await expect.element(reply).toHaveValue("sz1");
    expect(server.acts).toHaveLength(2);
    await userEvent.keyboard("{Escape}");
    await expect.element(reply).not.toBeInTheDocument();

    await userEvent.keyboard("z");
    await expect.element(shownCardTitle()).toHaveTextContent("Pick a database for the demo app");
    expect(server.acts.at(-1)).toEqual({
      threadId: "thread-c",
      action: { kind: "snooze" },
      via: "key",
    });
    await expect.element(screen.getByText("skipped once")).toBeVisible();

    // Two choices, so 4 has nothing to answer.
    await userEvent.keyboard("4");
    await userEvent.keyboard("o");
    expect(onOpenThread).toHaveBeenCalledTimes(1);
    expect(onOpenThread.mock.calls[0]?.[0].threadId).toBe("thread-b");
    await userEvent.keyboard("2");
    await expect.element(screen.getByText("All 18 working")).toBeVisible();
    expect(server.acts.slice(3)).toEqual([
      { threadId: "thread-b", action: { kind: "open" }, via: "key" },
      { threadId: "thread-b", action: { kind: "choice", index: 1 }, via: "key" },
    ]);

    // Only the option with a message and the choice gave a thread work, so only they fly up.
    expect(onWorkStarted.mock.calls.map(([started]) => started.threadId)).toEqual([
      "thread-a",
      "thread-b",
    ]);
    expect(onWorkStarted.mock.calls[0]?.[0].title).toBe("Add dark mode to the demo app");
    expect(onWorkStarted.mock.calls[0]?.[0].from).toBeInstanceOf(HTMLElement);
  });

  it("shows an undo toast for every action in its undo window, including one taken on another device", async () => {
    const server = new FakeCeoServer(
      line([card("thread-d", "Update the onboarding copy")], {
        pending: [
          {
            actionId: "from-phone",
            threadId: ThreadId.make("thread-e"),
            title: "Retry the nightly export",
            summary: "Sent: Run it again",
            commitsAt: COMMITS_AT,
          },
        ],
      }),
    );
    await using screen = await render(<Harness server={server} />);

    await screen.getByRole("button", { name: "Undo: Sent: Run it again" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Undo: Sent: Run it again" }))
      .not.toBeInTheDocument();
    expect(server.undos).toEqual(["from-phone"]);

    await userEvent.keyboard("s");
    const settled = screen.getByRole("button", { name: "Undo: Settled" });
    await expect.element(settled).toBeVisible();
    await expect.element(screen.getByText("All 18 working")).toBeVisible();

    // The window closes on the machine while the click is on its way.
    const release = server.holdUndos();
    await settled.click();
    server.commit("action-1");
    release();
    await expect.element(screen.getByText("Too late to undo: Settled")).toBeVisible();
    await expect.element(settled).not.toBeInTheDocument();
    expect(server.refusals).toEqual([]);
  });

  it("asks the assistant without replying and moves on during the check", async () => {
    const a = card("thread-a", "Checkout");
    const b = card("thread-b", "Search");
    const server = new FakeCeoServer(line([a, b]));
    await using screen = await render(<Harness server={server} />);
    const field = screen.getByRole("textbox", { name: /Ask your assistant/ });
    await field.fill("Did CI pass?");
    await userEvent.keyboard("{Enter}");
    await expect.element(shownCardTitle()).toHaveTextContent("Search");
    await expect.element(screen.getByText("Checking Checkout…")).toBeVisible();
    expect(server.acts).toEqual([
      { threadId: "thread-a", via: "typed", action: { kind: "refresh", question: "Did CI pass?" } },
    ]);
    await screen.getByRole("button", { name: "Refresh", exact: true }).click();
    expect(server.acts[1]).toEqual({
      threadId: "thread-b",
      via: "tap",
      action: { kind: "refresh" },
    });
  });

  it("takes only skip and open while its question is unread, and the rest once a later line has read it", async () => {
    const unread = card("thread-r1", "Rename the billing table", {
      reason: "waiting",
      questionUnread: true,
      brief: readyBrief("thread-r1", "It stopped to ask about the new name.", [
        "Keep the old name",
      ]),
    });
    const server = new FakeCeoServer(line([unread]));
    await using screen = await render(<Harness server={server} />);

    await expect.element(screen.getByText(CEO_QUESTION_UNREAD_REASON)).toBeVisible();
    for (const name of ["Settle", "Snooze to 8 AM", "Reply"]) {
      await expect.element(screen.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    for (const name of ["Skip", "View thread"]) {
      await expect.element(screen.getByRole("button", { name, exact: true })).toBeEnabled();
    }
    await expect.element(screen.getByRole("list", { name: "Answers" })).not.toBeInTheDocument();
    await userEvent.keyboard("sz1r");
    await expect.element(screen.getByRole("textbox", { name: /Ask your assistant/ })).toBeEnabled();
    await expect.element(screen.getByRole("textbox", { name: /Reply to/ })).not.toBeInTheDocument();
    expect(server.acts).toEqual([]);

    // CTO mode reads the question, one the next message answers, and sends the line again.
    server.push(
      line([
        {
          ...unread,
          questionUnread: false,
          question: {
            requestId: RuntimeRequestId.make("request-4"),
            kind: "question",
            text: "Keep the old table name?",
            questionId: null,
            choices: [],
            acceptsTypedAnswer: true,
            answeredBy: "message",
          },
        },
      ]),
    );
    await expect.element(screen.getByText(CEO_QUESTION_UNREAD_REASON)).not.toBeInTheDocument();
    await userEvent.keyboard("s");
    await expect.element(screen.getByText("All 18 working")).toBeVisible();
    expect(server.acts).toEqual([
      { threadId: "thread-r1", action: { kind: "settle" }, via: "key" },
    ]);
    expect(server.refusals).toEqual([]);
  });

  it("keeps the keys on the card after a mouse click on Undo, not in the thread's message box", async () => {
    using _focus = workspaceFocus();
    const server = new FakeCeoServer(
      line([card("thread-z1", "Tidy the docs index"), card("thread-z2", "Bump the lockfile")]),
    );
    await using screen = await render(
      <>
        {/* The side thread's message box, where the app sends focus that has nowhere else to go. */}
        <div {...workspaceAreaProps("composer", 2)}>
          <div contentEditable role="textbox" aria-label="Message" style={{ minHeight: 40 }} />
        </div>
        <Harness server={server} />
      </>,
    );
    await userEvent.keyboard("s");
    await expect.element(shownCardTitle()).toHaveTextContent("Bump the lockfile");

    // The clicked button leaves with its toast, and the app puts focus somewhere else.
    await screen.getByRole("button", { name: "Undo: Settled" }).click();
    await expect.element(shownCardTitle()).toHaveTextContent("Tidy the docs index");
    await expect.poll(() => document.activeElement !== document.body).toBe(true);
    await userEvent.keyboard("s");
    await expect.element(shownCardTitle()).toHaveTextContent("Bump the lockfile");
    expect(server.acts.at(-1)).toEqual({
      threadId: "thread-z1",
      action: { kind: "settle" },
      via: "key",
    });
    await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveTextContent("");
  });

  it("sends one undo for a double click, with no false too-late notice", async () => {
    const server = new FakeCeoServer(
      line([card("thread-k", "Bump the SDK version"), card("thread-l", "Fix the login redirect")]),
    );
    await using screen = await render(<Harness server={server} />);
    await userEvent.keyboard("s");
    const undoButton = screen.getByRole("button", { name: "Undo: Settled" });
    await expect.element(undoButton).toBeVisible();

    // Both clicks land before the button can show it is busy.
    const element = undoButton.element();
    if (!(element instanceof HTMLElement)) throw new Error("the undo button is not an element");
    element.click();
    element.click();
    await expect.element(shownCardTitle()).toHaveTextContent("Bump the SDK version");
    expect(server.undos).toEqual(["action-1"]);
    await expect.element(screen.getByText(/Too late to undo/)).not.toBeInTheDocument();
  });

  it("acts on nothing while an undo is on its way, then shows the undone card even behind a newer one", async () => {
    const server = new FakeCeoServer(
      line([card("thread-m", "Tidy the README"), card("thread-n", "Rename the env variables")]),
    );
    await using screen = await render(<Harness server={server} />);
    await userEvent.keyboard("s");
    await expect.element(shownCardTitle()).toHaveTextContent("Rename the env variables");

    const release = server.holdUndos();
    await screen.getByRole("button", { name: "Undo: Settled" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Settle", exact: true }))
      .toBeDisabled();
    await userEvent.keyboard("sz{ArrowRight}");
    // Another thread finishes before the undo lands, and its card goes in front.
    server.arrive(card("thread-o", "Rotate the signing key"));
    release();

    await expect.element(shownCardTitle()).toHaveTextContent("Tidy the README");
    expect(server.acts).toEqual([{ threadId: "thread-m", action: { kind: "settle" }, via: "key" }]);
    await userEvent.keyboard("z");
    await expect.element(shownCardTitle()).toHaveTextContent("Rotate the signing key");
    expect(server.acts.at(-1)).toEqual({
      threadId: "thread-m",
      action: { kind: "snooze" },
      via: "key",
    });
  });

  it("moves on when a card skipped once is skipped again", async () => {
    const server = new FakeCeoServer(
      line([
        card("thread-p", "Update the changelog", { skipped: true }),
        card("thread-q", "Pin the Node version", { skipped: true }),
      ]),
    );
    await using _screen = await render(<Harness server={server} />);
    await expect.element(shownCardTitle()).toHaveTextContent("Update the changelog");

    await userEvent.keyboard("{ArrowRight}");
    await expect.element(shownCardTitle()).toHaveTextContent("Pin the Node version");
    await userEvent.keyboard("s");
    await expect.element(shownCardTitle()).toHaveTextContent("Update the changelog");
    expect(server.acts).toEqual([
      { threadId: "thread-p", action: { kind: "skip" }, via: "key" },
      { threadId: "thread-q", action: { kind: "settle" }, via: "key" },
    ]);
  });

  it("keeps a reply draft with its card, and the next card's reply box starts empty", async () => {
    const server = new FakeCeoServer(
      line([
        card("thread-r", "Delete the staging bucket"),
        card("thread-s", "Run the production migration"),
      ]),
    );
    await using screen = await render(<Harness server={server} />);

    await userEvent.keyboard("r");
    await userEvent.keyboard("Yes, delete it");
    await userEvent.keyboard("{Escape}");
    // Back on the Reply button, among the card's actions, where → still skips.
    await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(shownCardTitle()).toHaveTextContent("Run the production migration");

    await userEvent.keyboard("r");
    const reply = screen.getByRole("textbox", { name: /Reply to Run the production migration/ });
    await expect.element(reply).toHaveValue("");
    await userEvent.keyboard("Not yet{Enter}");
    expect(server.acts.at(-1)).toEqual({
      threadId: "thread-s",
      action: { kind: "reply", text: "Not yet" },
      via: "typed",
    });
  });

  it("does not turn the rest of a sentence into keys when the card leaves mid-reply", async () => {
    using _timers = fakeTimers();
    const server = new FakeCeoServer(
      line([card("thread-t", "Archive old branches"), card("thread-u", "Upgrade the linter")]),
    );
    await using screen = await render(<Harness server={server} />);

    await userEvent.keyboard("r");
    const reply = screen.getByRole("textbox", { name: /Reply to Archive old branches/ });
    await expect.element(reply).toHaveFocus();
    await userEvent.keyboard("Looks good");
    // It starts running from another device, taking its reply box with it.
    server.leave("thread-t");
    await expect.element(reply).not.toBeInTheDocument();
    await userEvent.keyboard(" so ship it 1st");
    await expect.element(shownCardTitle()).toHaveTextContent("Upgrade the linter");
    expect(server.acts).toEqual([]);

    // Keys work again once the typing stops.
    await act(() => vi.advanceTimersByTime(CEO_TYPING_PAUSE_MS));
    await userEvent.keyboard("s");
    await expect.element(screen.getByText("All 18 working")).toBeVisible();
    expect(server.acts).toEqual([{ threadId: "thread-u", action: { kind: "settle" }, via: "key" }]);
  });

  it("offers only what the machine takes on approvals and questions answered by their choices", async () => {
    const approval: CeoPendingQuestion = {
      requestId: RuntimeRequestId.make("request-2"),
      kind: "approval",
      text: "Run rm -rf build?",
      questionId: null,
      choices: [],
      acceptsTypedAnswer: false,
      answeredBy: "thread",
    };
    const choicesOnly: CeoPendingQuestion = {
      requestId: RuntimeRequestId.make("request-3"),
      kind: "question",
      text: "Which region should the demo deploy to?",
      questionId: "region",
      choices: [{ label: "us-east" }, { label: "eu-west" }],
      acceptsTypedAnswer: false,
      answeredBy: "card",
    };
    const server = new FakeCeoServer(
      line([
        card("thread-v", "Clean the build folder", {
          reason: "waiting",
          question: approval,
          brief: readyBrief("thread-v", "It wants to delete the build folder.", ["Approve it"]),
        }),
        card("thread-w", "Deploy the demo", { reason: "waiting", question: choicesOnly }),
      ]),
    );
    await using screen = await render(<Harness server={server} />);

    await expect.element(screen.getByText("Approve or decline it in the thread.")).toBeVisible();
    for (const name of ["Settle", "Snooze to 8 AM", "Reply"]) {
      await expect.element(screen.getByRole("button", { name, exact: true })).toBeDisabled();
    }
    await expect
      .element(screen.getByRole("button", { name: "View thread", exact: true }))
      .toBeEnabled();
    await expect.element(screen.getByRole("list", { name: "Answers" })).not.toBeInTheDocument();
    await userEvent.keyboard("szr1");
    expect(server.acts).toEqual([]);

    await userEvent.keyboard("{ArrowRight}");
    await expect.element(shownCardTitle()).toHaveTextContent("Deploy the demo");
    await expect
      .element(screen.getByText("It can be settled once its question has an answer."))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Settle", exact: true }))
      .toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Reply", exact: true })).toBeDisabled();
    await userEvent.keyboard("sr");
    await expect.element(screen.getByRole("textbox", { name: /Ask your assistant/ })).toBeEnabled();
    await expect.element(screen.getByRole("textbox", { name: /Reply to/ })).not.toBeInTheDocument();
    await userEvent.keyboard("z");
    await expect.element(shownCardTitle()).toHaveTextContent("Clean the build folder");
    expect(server.acts).toEqual([
      { threadId: "thread-v", action: { kind: "skip" }, via: "key" },
      { threadId: "thread-w", action: { kind: "snooze" }, via: "key" },
    ]);
    expect(server.refusals).toEqual([]);
  });

  it("keeps the card being read when a newer one arrives in front, and brings an undone card back", async () => {
    const billing = card("thread-h", "Update the billing page", {
      brief: readyBrief("thread-h", "The billing page shows the new plans.", ["Ship it"]),
    });
    const upload = card("thread-i", "Fix the flaky upload test");
    const server = new FakeCeoServer(line([billing, upload]));
    await using screen = await render(<Harness server={server} />);
    await expect.element(shownCardTitle()).toHaveTextContent("Update the billing page");

    // A thread finishes mid-read, and the line puts the newest card first.
    server.push(line([card("thread-j", "Rotate the API keys"), billing, upload]));
    await expect.element(screen.getByText("Up next: Rotate the API keys")).toBeVisible();
    await expect.element(shownCardTitle()).toHaveTextContent("Update the billing page");
    await userEvent.keyboard("1");
    await expect.element(shownCardTitle()).toHaveTextContent("Rotate the API keys");
    expect(server.acts).toEqual([
      { threadId: "thread-h", action: { kind: "option", index: 0 }, via: "key" },
    ]);

    await screen.getByRole("button", { name: "Undo: Sent" }).click();
    await expect.element(shownCardTitle()).toHaveTextContent("Update the billing page");
    await expect.element(screen.getByText("Up next: Rotate the API keys")).toBeVisible();
  });

  it("with the line empty says how many threads are working, and chimes when the next card arrives", async () => {
    const chime = vi.fn<() => void>();
    const server = new FakeCeoServer(null);
    await using screen = await render(<Harness server={server} chime={chime} />);

    await expect.element(screen.getByText("Loading the line…")).toBeVisible();
    server.push(line([]));
    await expect.element(screen.getByText("All 18 working")).toBeVisible();
    expect(chime).not.toHaveBeenCalled();

    server.push(line([card("thread-f", "Write the release notes")]));
    await expect.element(shownCardTitle()).toHaveTextContent("Write the release notes");
    expect(chime).toHaveBeenCalledTimes(1);

    server.push(
      line([
        card("thread-f", "Write the release notes"),
        card("thread-g", "Fix the flaky upload test"),
      ]),
    );
    await expect.element(screen.getByText("Up next: Fix the flaky upload test")).toBeVisible();
    expect(chime).toHaveBeenCalledTimes(1);
  });

  it("does not chime when an undo here brings back the last card", async () => {
    const chime = vi.fn<() => void>();
    const server = new FakeCeoServer(line([card("thread-x", "Rebase the docs branch")]));
    await using screen = await render(<Harness server={server} chime={chime} />);

    await userEvent.keyboard("s");
    await expect.element(screen.getByText("All 18 working")).toBeVisible();
    await screen.getByRole("button", { name: "Undo: Settled" }).click();
    await expect.element(shownCardTitle()).toHaveTextContent("Rebase the docs branch");
    expect(chime).not.toHaveBeenCalled();

    await userEvent.keyboard("s");
    await expect.element(screen.getByText("All 18 working")).toBeVisible();
    server.commit("action-2");
    server.arrive(card("thread-y", "Review the dependency bump"));
    await expect.element(shownCardTitle()).toHaveTextContent("Review the dependency bump");
    expect(chime).toHaveBeenCalledTimes(1);
  });

  it("shows what each option sends and does outside the thread, and the loose ends nobody owns or that cost money first", async () => {
    const sendsLong =
      "Ship the search page behind its flag, run the end-to-end suite against the preview, " +
      "and post the before and after screenshots in the pull request before you merge it.";
    const written = readyBrief("thread-m", "The new search page works on the preview.", []);
    if (written.status !== "ready") throw new Error("the brief should be written");
    const brief: CeoBriefState = {
      status: "ready",
      brief: {
        ...written.brief,
        options: [
          {
            label: "Ship it",
            messageToThread: sendsLong,
            after: "keep",
            snoozeUntil: null,
            outsideEffect: null,
          },
          {
            label: "Ship it and tell the team",
            messageToThread: "Merge it, then post the launch note in #web.",
            after: "keep",
            snoozeUntil: null,
            outsideEffect: 'Merges the pull request and posts in #web as you: "Search is live."',
          },
          {
            label: "Call it done",
            messageToThread: null,
            after: "settle",
            snoozeUntil: null,
            outsideEffect: null,
          },
        ],
        looseEnds: [
          {
            kind: "pr",
            what: "The docs pull request waits on review",
            evidence: "Its pull request is open with no reviewer.",
            coveredBy: "The nightly review",
          },
          {
            kind: "branch",
            what: "The spike branch was never deleted",
            evidence: "The branch is still on the remote.",
            coveredBy: null,
          },
          {
            kind: "resource",
            what: "A preview database is still running",
            evidence: "The thread created it and never removed it.",
            coveredBy: null,
          },
        ],
      },
    };
    const server = new FakeCeoServer(line([card("thread-m", "Build the search page", { brief })]));
    await using screen = await render(<Harness server={server} />);

    const message = screen.getByText(sendsLong);
    await expect.element(message).toBeVisible();
    const lines = () => {
      const element = message.element();
      return Math.round(
        element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight),
      );
    };
    expect(lines()).toBe(1);
    const more = screen.getByRole("button", { name: "Message for Ship it" });
    await expect.element(more).toHaveAttribute("aria-expanded", "false");
    // Only an option that sends something has a message to open.
    await expect
      .element(screen.getByRole("button", { name: "Message for Call it done" }))
      .not.toBeInTheDocument();
    await more.click();
    await expect.element(more).toHaveAttribute("aria-expanded", "true");
    expect(lines()).toBeGreaterThan(1);

    await expect.element(screen.getByText("Costs money")).toBeVisible();
    await expect.element(screen.getByText(/A preview database is still running/)).toBeVisible();
    await screen.getByText("More context").click();
    const looseEnds = screen.getByRole("region", { name: "Loose ends" }).getByRole("listitem");
    await expect.element(looseEnds.nth(0)).toMatchTextContent(/The spike branch was never deleted/);
    await expect.element(looseEnds.nth(0)).not.toMatchTextContent(/No owner/);
    await expect
      .element(looseEnds.nth(1))
      .toMatchTextContent(/The docs pull request waits on review/);
    await expect.element(looseEnds.nth(1)).toMatchTextContent(/Covered by The nightly review/);

    // What a pick does beyond the thread shows on it, unasked, and only on the pick that does it.
    const tellsTeam = screen.getByRole("button", { name: /^Ship it and tell the team/ });
    await expect
      .element(screen.getByText(/Merges the pull request and posts in #web/))
      .toBeVisible();
    await expect
      .element(tellsTeam)
      .toHaveAccessibleDescription(
        /^Merges the pull request and posts in #web as you: "Search is live\."$/,
      );
    await expect
      .element(screen.getByRole("button", { name: /^Ship it ?Ship the search/ }))
      .not.toHaveAttribute("aria-describedby");
    expect(document.querySelectorAll("[data-ceo-outside-effect]")).toHaveLength(1);

    // Still one press to pick, with no step to confirm.
    await userEvent.keyboard("2");
    await expect.element(screen.getByText("All 18 working")).toBeVisible();
    expect(server.acts).toEqual([
      { threadId: "thread-m", action: { kind: "option", index: 1 }, via: "key" },
    ]);
  });

  it("says once for the card what every answer does outside the thread when they all match", async () => {
    const unchecked =
      "Not checked: written from the run summary, so what this does outside the thread is unknown.";
    const written = readyBrief("thread-n", "The release notes are drafted.", [
      "Publish them",
      "Hold them a day",
    ]);
    if (written.status !== "ready") throw new Error("the brief should be written");
    const brief: CeoBriefState = {
      status: "ready",
      brief: {
        ...written.brief,
        options: written.brief.options.map((option) => ({ ...option, outsideEffect: unchecked })),
      },
    };
    const server = new FakeCeoServer(
      line([card("thread-n", "Draft the release notes", { brief })]),
    );
    await using screen = await render(<Harness server={server} />);

    const said = unchecked;
    await expect.element(screen.getByText(said)).toBeVisible();
    expect(document.querySelectorAll("[data-ceo-outside-effect]")).toHaveLength(1);
    // Each answer is still described by it, for a screen reader.
    for (const label of ["Publish them", "Hold them a day"]) {
      await expect
        .element(screen.getByRole("button", { name: new RegExp(`^${label}`) }))
        .toHaveAccessibleDescription(said);
    }
  });

  it("keeps the card being read in place when its brief arrives and the line moves it to the back", async () => {
    const settled = card("thread-r", "Tidy the old migrations", {
      reason: "settled_too_early",
      brief: { status: "writing", startedAt: AS_OF },
    });
    const others = [
      card("thread-r2", "Fix the login redirect"),
      card("thread-r3", "Update the README"),
    ];
    const server = new FakeCeoServer(line([settled, ...others]));
    await using screen = await render(<Harness server={server} />);
    await expect.element(shownCardTitle()).toHaveTextContent("Tidy the old migrations");

    // Its brief says to leave it settled, so the machine moves it behind the other cards.
    const written = readyBrief("thread-r", "Another thread already tidied the migrations.", []);
    if (written.status !== "ready") throw new Error("the brief should be written");
    const leaveSettled: CeoBriefState = {
      status: "ready",
      brief: {
        ...written.brief,
        verdict: "settle",
        options: [
          {
            label: "Leave it settled",
            messageToThread: null,
            after: "settle",
            snoozeUntil: null,
            outsideEffect: null,
          },
        ],
      },
    };
    server.push(line([...others, { ...settled, brief: leaveSettled }]));
    await expect
      .element(screen.getByText("Another thread already tidied the migrations."))
      .toBeVisible();
    await expect.element(shownCardTitle()).toHaveTextContent("Tidy the old migrations");

    await userEvent.keyboard("1");
    await expect.element(shownCardTitle()).toHaveTextContent("Fix the login redirect");
    expect(server.acts).toEqual([
      { threadId: "thread-r", action: { kind: "option", index: 0 }, via: "key" },
    ]);
  });

  it("leaves a thread unvisited while its card is skipped past, and visits it once the card stays in front or is answered", async () => {
    const titles = [
      "Tidy the changelog",
      "Bump the test runner",
      "Fix the date picker",
      "Rename the config flag",
      "Trim the bundle",
    ];
    const ids = titles.map((_, index) => `thread-visit-${index + 1}`);
    const lastVisitedAt = finishedThreads(ids);
    let focused = true;
    using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    using _timers = fakeTimers();
    vi.setSystemTime(Date.parse(AS_OF));
    const server = new FakeCeoServer(
      line(
        ids.map((id, index) =>
          card(id, titles[index] ?? id, {
            brief: readyBrief(id, "It finished.", ["Ship it"]),
          }),
        ),
      ),
    );
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <VisitingPage server={server} />
      </AppAtomRegistryProvider>,
    );

    // Five cards in three seconds: a glance at each, not a visit.
    for (const title of titles) {
      await expect.element(shownCardTitle()).toHaveTextContent(title);
      await userEvent.keyboard("{ArrowRight}");
      await act(() => vi.advanceTimersByTime(600));
    }
    await expect.element(shownCardTitle()).toHaveTextContent("Tidy the changelog");
    expect(lastVisitedAt()).toEqual(ids.map(() => LAST_VISIT));
    expect(mocks.visitRun).not.toHaveBeenCalled();

    // Time with the window in the back does not count toward staying on a card.
    focused = false;
    await act(() => window.dispatchEvent(new Event("blur")));
    await act(() => vi.advanceTimersByTime(CEO_VISIT_DWELL_MS * 2));
    focused = true;
    await act(() => window.dispatchEvent(new Event("focus")));
    expect(mocks.visitRun).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(CEO_VISIT_DWELL_MS));
    await expect
      .poll(lastVisitedAt)
      .toEqual([FINISHED, LAST_VISIT, LAST_VISIT, LAST_VISIT, LAST_VISIT]);

    // An answer counts at once.
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(shownCardTitle()).toHaveTextContent("Bump the test runner");
    await userEvent.keyboard("1");
    await expect.element(shownCardTitle()).toHaveTextContent("Fix the date picker");
    await expect
      .poll(lastVisitedAt)
      .toEqual([FINISHED, FINISHED, LAST_VISIT, LAST_VISIT, LAST_VISIT]);
  });

  it("visits a thread answered from its card even when the window has gone to the back", async () => {
    const lastVisitedAt = finishedThreads(["thread-away-answered", "thread-away-next"]);
    // The answer lands after the user switched to another app: visible, but not in front.
    using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const server = new FakeCeoServer(
      line([
        card("thread-away-answered", "Rename the billing tables", {
          brief: readyBrief("thread-away-answered", "The rename is ready.", ["Ship it"]),
        }),
        card("thread-away-next", "Archive the old dashboards"),
      ]),
    );
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <VisitingPage server={server} />
      </AppAtomRegistryProvider>,
    );
    await act(() => window.dispatchEvent(new Event("blur")));

    await userEvent.keyboard("1");
    await expect.element(shownCardTitle()).toHaveTextContent("Archive the old dashboards");
    // Only the thread dealt with: the one now on screen waits for the window to come back.
    await expect.poll(lastVisitedAt).toEqual([FINISHED, LAST_VISIT]);
  });
});

/** What the voice reports it did, one action at a time, as `useCeoVoice` hands each to the page. */
class FakeVoiceActions {
  private readonly listeners = new Set<(action: CeoVoiceAction) => void>();

  readonly subscribe = (listener: (action: CeoVoiceAction) => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  report(threadId: string, outcome: CeoVoiceAction["outcome"]) {
    const pending = outcome === "pending";
    const action: CeoVoiceAction = {
      key: `voice-${threadId}`,
      threadId: ThreadId.make(threadId),
      title: threadId,
      outcome,
      summary: pending ? "Ship it" : "Skipped",
      actionId: pending ? `action-${threadId}` : null,
      undoUntilMs: pending ? Date.parse(COMMITS_AT) : null,
    };
    for (const listener of this.listeners) listener(action);
  }
}

/** CTO mode's page as far as the voice's visits go. */
function VoiceVisitingPage(props: { readonly voice: FakeVoiceActions }) {
  const visitOnVoiceAction = useCeoVoiceActionVisit(VISITS_ENVIRONMENT);
  useEffect(() => props.voice.subscribe(visitOnVoiceAction), [props.voice, visitOnVoiceAction]);
  return null;
}

describe("CTO mode voice actions", () => {
  it("replaces the spoken pick with the exact rejection even when the next receipt is a success", async () => {
    const target = card("thread-a", "Ship the fix");
    const spoken: CeoVoiceAction = {
      key: "spoken",
      threadId: target.threadId,
      title: target.title,
      outcome: "pending",
      summary: "Ship it",
      actionId: "pick",
      undoUntilMs: Date.parse(COMMITS_AT),
    };
    const note = { threadId: target.threadId, title: target.title, at: AS_OF };
    const server = new FakeCeoServer(line([target]));
    await using screen = await render(<Harness server={server} voiceActions={[spoken]} />);
    for (const [kind, label] of [
      ["stale", "Voice: nothing changed"],
      ["failed", "Voice: not sent"],
      ["undone", "Undone"],
    ] as const) {
      await act(() =>
        server.push(
          line([target], {
            notes: [
              { ...note, id: "rejection", actionId: "pick", kind, text: "No delivery" },
              { ...note, id: "other", actionId: "other", kind: "sent", text: "Sent: Ship it" },
            ],
          }),
        ),
      );
      await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
      await expect.element(screen.getByText("Voice did this")).not.toBeInTheDocument();
    }
  });
  it("visit a thread at once when the voice answers its card, even with the window in the back, but not when the voice skips it or changes nothing", async () => {
    const lastVisitedAt = finishedThreads([
      "thread-voice-answered",
      "thread-voice-skipped",
      "thread-voice-stale",
    ]);
    // The user talks to the voice from another app: this window is visible but not in front.
    using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    using _visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const voice = new FakeVoiceActions();
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <VoiceVisitingPage voice={voice} />
      </AppAtomRegistryProvider>,
    );
    await act(() => window.dispatchEvent(new Event("blur")));

    await act(() => {
      voice.report("thread-voice-skipped", "done");
      voice.report("thread-voice-stale", "stale");
      voice.report("thread-voice-answered", "pending");
    });
    await expect.poll(lastVisitedAt).toEqual([FINISHED, LAST_VISIT, LAST_VISIT]);
    expect(mocks.visitRun).toHaveBeenCalledOnce();
  });
});

function factoryCard(overrides: Partial<CeoFactoryCard> = {}): CeoFactoryCard {
  return {
    askId: FactoryAskId.make("ask-split"),
    kind: "split_approval",
    cardKey: "ask-split|1",
    factoryProjectId: FactoryProjectId.make("factory-billing"),
    projectTitle: "Billing revamp",
    projectId: ProjectId.make("project-demo"),
    leadThreadId: ThreadId.make("thread-lead"),
    taskId: null,
    taskTitle: null,
    title: "Start Billing revamp? 2 tasks",
    body: "",
    pullRequestUrl: null,
    options: [
      { key: "start", label: "Start", outsideEffect: "Starts workers." },
      { key: "start_full_stop", label: "Start as full stop", outsideEffect: null },
      { key: "redo", label: "Ask the lead to redo the split", outsideEffect: null },
      { key: "cancel", label: "Cancel", outsideEffect: null },
    ],
    recommended: "start",
    acceptsText: true,
    tasks: [
      {
        title: "Add the invoice table",
        kind: "feature",
        complexity: "normal",
        model: "flash-model",
      },
      { title: "Speed up the ledger query", kind: "perf", complexity: "complex", model: null },
    ],
    since: AS_OF,
    skipped: false,
    position: 0,
    ...overrides,
  };
}

const mergeCard = factoryCard({
  askId: FactoryAskId.make("ask-merge"),
  kind: "merge",
  cardKey: "ask-merge|1",
  taskTitle: "Export invoices as CSV",
  title: "Merge Export invoices as CSV?",
  body: "Review passed and checks are green.",
  pullRequestUrl: "https://example.test/pr/7",
  options: [
    { key: "merge", label: "Merge", outsideEffect: null },
    { key: "hold", label: "Hold", outsideEffect: null },
  ],
  recommended: "merge",
  acceptsText: false,
  tasks: [],
  position: 2,
});

describe("CeoCardView factory cards", () => {
  it("answers a split approval by key, then walks to a thread card and a merge card that takes no reply", async () => {
    const server = new FakeCeoServer(
      line(
        [
          card("thread-a", "Add dark mode to the demo app", {
            brief: readyBrief("thread-a", "Dark mode works on every page.", ["Merge it"]),
          }),
        ],
        { factory: [factoryCard(), mergeCard], toGo: 3 },
      ),
    );
    await using screen = await render(<Harness server={server} />);

    await expect.element(shownCardTitle()).toHaveTextContent("Billing revamp");
    const tasks = screen.getByRole("list", { name: "Proposed tasks" });
    await expect.element(tasks.getByText("Add the invoice table")).toBeVisible();
    await expect.element(tasks.getByText("Complex")).toBeVisible();
    // The fixed options read in the user's language, with what each does under it.
    await expect
      .element(screen.getByText(/The lead merges each approved pull request/))
      .toBeVisible();
    await expect.element(screen.getByText(/Up next: Add dark mode to the demo app/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Settle/ })).not.toBeInTheDocument();

    await userEvent.keyboard("2");
    expect(server.factoryActs).toEqual([
      { askId: "ask-split", action: { kind: "option", key: "start_full_stop" }, via: "key" },
    ]);
    await expect.element(shownCardTitle()).toHaveTextContent("Add dark mode to the demo app");
    await userEvent.keyboard("1");
    await expect
      .element(shownCardTitle())
      .toHaveTextContent("Billing revamp · Export invoices as CSV");
    await expect
      .element(screen.getByRole("link", { name: "Open the pull request" }))
      .toHaveAttribute("href", "https://example.test/pr/7");
    await userEvent.keyboard("r");
    await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
    await userEvent.keyboard("2");
    expect(server.factoryActs.at(-1)).toEqual({
      askId: "ask-merge",
      action: { kind: "option", key: "hold" },
      via: "key",
    });
  });

  it("shows a model-written body and pull request link without loading or opening anything they name", async () => {
    const hostile = factoryCard({
      ...mergeCard,
      body: [
        "Review passed and **checks** are green.",
        "![tracking pixel](https://tracker.example/pixel.png)",
        '<img src="https://tracker.example/raw.png" onerror="window.__factoryBodyRan = true">',
        "See [the config](vscode://file/etc/hosts) and [the docs](https://docs.example/merge).",
      ].join("\n\n"),
      pullRequestUrl: "javascript:window.__factoryBodyRan = true",
    });
    const server = new FakeCeoServer(line([], { factory: [hostile], toGo: 1 }));
    await using screen = await render(<Harness server={server} />);

    await expect
      .element(shownCardTitle())
      .toHaveTextContent("Billing revamp · Export invoices as CSV");
    await expect.element(screen.getByText(/Review passed and/)).toBeVisible();
    await expect.element(screen.getByText(/tracking pixel/)).toBeVisible();
    await expect.element(screen.getByText(/See the config and the docs/)).toBeVisible();
    const shown = document.querySelector("[data-ceo-factory-card]");
    expect(shown?.querySelectorAll("img, video, audio, iframe")).toHaveLength(0);
    expect(shown?.querySelectorAll("a")).toHaveLength(0);
    expect(Reflect.get(window, "__factoryBodyRan")).toBeUndefined();
  });

  it("offers the lead's thread only once it has started", async () => {
    const waiting = factoryCard({
      askId: FactoryAskId.make("ask-planner"),
      kind: "decision",
      cardKey: "ask-planner|1",
      leadStarted: false,
      title: "No planner model is set for Billing revamp",
      body: "Pick a planner model in the agent factory settings, then Retry.",
      options: [
        { key: "retry", label: "Retry", outsideEffect: null },
        { key: "cancel", label: "Cancel", outsideEffect: null },
      ],
      recommended: "retry",
      tasks: [],
    });
    const server = new FakeCeoServer(line([], { factory: [waiting], toGo: 1 }));
    const onOpenLead = vi.fn<(card: CeoFactoryCard) => void>();
    await using screen = await render(<Harness server={server} onOpenLead={onOpenLead} />);

    await expect.element(shownCardTitle()).toHaveTextContent("Billing revamp");
    await expect.element(screen.getByRole("button", { name: /View lead/ })).not.toBeInTheDocument();
    await userEvent.keyboard("o");
    expect(onOpenLead).not.toHaveBeenCalled();

    server.setFactory([{ ...waiting, cardKey: "ask-planner|2", leadStarted: true }]);
    await userEvent.click(screen.getByRole("button", { name: /View lead/ }));
    expect(onOpenLead).toHaveBeenCalledTimes(1);
    expect(onOpenLead.mock.calls[0]?.[0].askId).toBe("ask-planner");
  });

  it("sends typed notes on a split approval as a redo for the lead", async () => {
    const server = new FakeCeoServer(line([], { factory: [factoryCard()], toGo: 1 }));
    await using screen = await render(<Harness server={server} />);

    await expect.element(shownCardTitle()).toHaveTextContent("Billing revamp");
    await userEvent.keyboard("r");
    const notes = screen.getByRole("textbox", { name: "Redo with notes" });
    await expect.element(notes).toHaveFocus();
    await userEvent.keyboard("Split the ledger work in two{Enter}");
    expect(server.factoryActs).toEqual([
      {
        askId: "ask-split",
        action: { kind: "reply", text: "Split the ledger work in two" },
        via: "typed",
      },
    ]);
  });
});
