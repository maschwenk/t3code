import type {
  CeoCard,
  CeoFactoryCard,
  CeoFactoryCardKind,
  FactoryAsk,
  FactoryAskId,
  FactoryProject,
  FactoryTask,
} from "@t3tools/contracts";

/**
 * What each fixed option does, in English for the voice; the apps translate it by kind and key.
 * A decision's options only tell the lead, so they have none.
 */
const FIXED_OPTION_EFFECTS: Readonly<Record<string, string>> = {
  "split_approval.start":
    "Starts workers on these tasks. The lead merges each approved pull request and checks it after merge.",
  "split_approval.start_full_stop":
    "Starts workers on these tasks. Each approved pull request comes back here before it merges.",
  "split_approval.redo": "Cancels these tasks and has the lead split the document again.",
  "split_approval.cancel": "Cancels the project. No workers start.",
  "merge.merge": "The lead merges the pull request, then checks it after merge.",
  "merge.hold": "Leaves the pull request open. Bring the card back from the factory board.",
  "failed_proof.retry": "Runs the after-merge check again.",
  "failed_proof.revert": "The lead opens a pull request that reverts the change.",
  "failed_proof.investigate": "The lead looks into why the check failed.",
  "failed_proof.stop": "Marks the task failed. Nothing more runs for it.",
  "approval.approve": "Lets the agent do what this card names, in your name.",
  "approval.deny": "Tells the agent no.",
};

export type UnplacedFactoryCard = Omit<CeoFactoryCard, "position">;

const isCardKind = (kind: FactoryAsk["kind"]): kind is CeoFactoryCardKind => kind !== "question";

/**
 * The card for an open ask to the user, or null when it doesn't reach CTO mode: a question for
 * the lead, a paused or cancelled project, or a project without a lead thread to open.
 */
export function factoryCardOf(input: {
  readonly ask: FactoryAsk;
  readonly project: FactoryProject | undefined;
  readonly tasks: ReadonlyMap<FactoryTask["id"], FactoryTask>;
  readonly skipped: ReadonlyMap<FactoryAskId, string>;
}): UnplacedFactoryCard | null {
  const { ask, project } = input;
  const kind = ask.kind;
  if (ask.status !== "open" || ask.addressedTo !== "user" || !isCardKind(kind)) return null;
  if (project === undefined || project.leadThreadId === null) return null;
  if (project.state === "paused" || project.state === "cancelled" || project.state === "done") {
    return null;
  }
  const task = ask.taskId === null ? undefined : input.tasks.get(ask.taskId);
  const cardKey = `${ask.id}|${ask.updatedAt}`;
  const proposed =
    kind === "split_approval"
      ? [...input.tasks.values()]
          .filter((each) => each.projectId === project.id && each.state === "proposed")
          .toSorted((a, b) => a.ordinal - b.ordinal)
      : [];
  return {
    askId: ask.id,
    kind,
    cardKey,
    factoryProjectId: project.id,
    projectTitle: project.title,
    projectId: project.projectId,
    leadThreadId: project.leadThreadId,
    leadStarted: project.leadStartedAt !== null,
    taskId: ask.taskId,
    taskTitle: task?.title ?? null,
    title: ask.title,
    // The split's own body lists the tasks, which the card shows from `tasks`; above them goes the
    // lead's summary of what the split covers, leaves out and risks.
    body: kind === "split_approval" ? (project.splitSummary ?? "") : ask.body,
    pullRequestUrl: task?.result?.kind === "pull_request" ? task.result.pullRequestUrl : null,
    options: ask.options.map((option) => ({
      key: option.key,
      label: option.label,
      outsideEffect: FIXED_OPTION_EFFECTS[`${kind}.${option.key}`] ?? null,
    })),
    recommended: ask.recommended,
    acceptsText: kind === "decision" || kind === "split_approval",
    tasks: proposed.map((each) => ({
      title: each.title,
      kind: each.kind,
      complexity: each.complexity,
      model: each.modelRoute?.model ?? null,
    })),
    since: ask.createdAt,
    skipped: input.skipped.get(ask.id) === cardKey,
  };
}

/** Cards that hold up workers until answered. */
const BLOCKS_WORKERS: ReadonlySet<CeoFactoryCardKind> = new Set(["split_approval", "approval"]);

const millis = (iso: string) => Date.parse(iso);

const byAge = (left: UnplacedFactoryCard, right: UnplacedFactoryCard) =>
  millis(left.since) - millis(right.since) || left.askId.localeCompare(right.askId);

type Slot =
  | { readonly kind: "thread" }
  | { readonly kind: "factory"; readonly card: UnplacedFactoryCard };

/**
 * Where factory cards go among the thread cards: after the `broughtBack` threads the user asked
 * to see again (first in `threadCards`); then split approvals and approvals, since they hold up
 * workers; the other asks among the threads waiting on the user, oldest first; skipped ones at
 * the back in skip order. Thread cards keep their own order.
 */
export function placeFactoryCards(
  threadCards: ReadonlyArray<Pick<CeoCard, "reason" | "skipped" | "since">>,
  factory: ReadonlyArray<UnplacedFactoryCard>,
  skipOrder: ReadonlyArray<FactoryAskId>,
  broughtBack = 0,
): ReadonlyArray<CeoFactoryCard> {
  const live = factory.filter((card) => !card.skipped);
  const front = live.filter((card) => BLOCKS_WORKERS.has(card.kind)).toSorted(byAge);
  const waiting = live.filter((card) => !BLOCKS_WORKERS.has(card.kind)).toSorted(byAge);
  const skipRank = new Map(skipOrder.map((askId, index) => [askId, index]));
  const skipped = factory
    .filter((card) => card.skipped)
    .toSorted(
      (left, right) =>
        (skipRank.get(left.askId) ?? 0) - (skipRank.get(right.askId) ?? 0) || byAge(left, right),
    );
  const slots: Array<Slot> = [];
  let thread = 0;
  for (; thread < Math.min(broughtBack, threadCards.length); thread++)
    slots.push({ kind: "thread" });
  for (const card of front) slots.push({ kind: "factory", card });
  for (const card of waiting) {
    while (
      thread < threadCards.length &&
      threadCards[thread]!.reason === "waiting" &&
      !threadCards[thread]!.skipped &&
      millis(threadCards[thread]!.since) <= millis(card.since)
    ) {
      slots.push({ kind: "thread" });
      thread += 1;
    }
    slots.push({ kind: "factory", card });
  }
  for (; thread < threadCards.length; thread++) slots.push({ kind: "thread" });
  for (const card of skipped) slots.push({ kind: "factory", card });
  return slots.flatMap((slot, position) =>
    slot.kind === "factory" ? [{ ...slot.card, position }] : [],
  );
}
