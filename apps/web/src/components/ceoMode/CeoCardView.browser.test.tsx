import {
  type CeoActResult,
  type CeoBriefState,
  type CeoCard,
  type CeoCardAction,
  type CeoLine,
  type CeoPendingQuestion,
  type CeoUndoResult,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  type CeoActVia,
  type CeoCallOutcome,
  CeoCardView,
  type CeoWorkStarted,
  useCeoShownCard,
} from "./CeoCardView";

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
 * Stands in for the machine's CEO mode: answers card calls the way the server does (an answered
 * card leaves the line during its undo window, a skip goes to the back) and lets a test push the
 * line another device or a finished thread would produce.
 */
class FakeCeoServer {
  private current: CeoLine | null;
  private readonly listeners = new Set<() => void>();
  private readonly held = new Map<string, CeoCard>();
  private nextAction = 1;
  readonly acts: Array<{ threadId: string; action: CeoCardAction; via: CeoActVia }> = [];
  readonly undos: Array<string> = [];
  undoAnswer: CeoUndoResult["outcome"] | null = null;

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
    this.push({ ...next, toGo: next.cards.length });
  }

  readonly act = async (
    target: CeoCard,
    action: CeoCardAction,
    via: CeoActVia,
  ): Promise<CeoCallOutcome<CeoActResult>> => {
    this.acts.push({ threadId: target.threadId, action, via });
    if (action.kind === "open") return { kind: "answered", result: { outcome: "done" } };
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

  readonly undo = async (actionId: string): Promise<CeoCallOutcome<CeoUndoResult>> => {
    this.undos.push(actionId);
    if (this.undoAnswer !== null) return { kind: "answered", result: { outcome: this.undoAnswer } };
    const returned = this.held.get(actionId);
    this.held.delete(actionId);
    // Where it lands depends on the rest of the line; last is the case that needs care.
    this.change((now) => ({
      cards: returned === undefined ? now.cards : [...now.cards, returned],
      pending: now.pending.filter((entry) => entry.actionId !== actionId),
    }));
    return { kind: "answered", result: { outcome: "undone" } };
  };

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
  readonly chime?: () => void;
  readonly onOpenThread?: (card: CeoCard) => void;
  readonly onWorkStarted?: (started: CeoWorkStarted) => void;
}) {
  const current = useSyncExternalStore(props.server.subscribe, props.server.getLine);
  const shown = useCeoShownCard(current);
  return (
    <CeoCardView
      line={current}
      shown={shown}
      keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
      canAct
      act={props.server.act}
      undo={props.server.undo}
      onOpenThread={props.onOpenThread ?? (() => undefined)}
      onWorkStarted={props.onWorkStarted ?? (() => undefined)}
      onGesture={() => undefined}
      chime={props.chime ?? (() => undefined)}
    />
  );
}

const shownCardTitle = () =>
  page.getByRole("region", { name: "Current card" }).getByRole("heading");

describe("CeoCardView", () => {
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

    // The window closes on the machine before the click lands.
    server.undoAnswer = "too_late";
    await settled.click();
    await expect.element(screen.getByText("Too late to undo: Settled")).toBeVisible();
    server.commit("action-1");
    await expect.element(settled).not.toBeInTheDocument();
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
});
