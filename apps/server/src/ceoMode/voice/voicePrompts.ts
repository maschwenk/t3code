import {
  type CeoAnyCard,
  type CeoBriefOption,
  type CeoCard,
  ceoCardId,
  type CeoFactoryCard,
  type CeoFactoryOption,
  CEO_QUESTION_UNREAD_REASON,
  isCeoFactoryCard,
} from "@t3tools/contracts";

/**
 * The voice model's instructions, fixed for the whole session. Card text never goes here: an
 * appended instruction stays for the rest of the session, and in testing every card added that
 * way made later requests skip the backend or get a made-up "done".
 */
export const CEO_VOICE_INSTRUCTIONS = `You are the voice of CTO mode in T3 Code. The user walks through their stalled agent threads one card at a time. Each card says what happened in a thread, what it needs from the user, and two to four options.

Style: one or two short sentences per thread. No preamble, no filler, no greetings, no sign-offs. Calm and quick.

Backchannel policy: Do not produce any backchannel interjections while the user is speaking. Stay silent until it is your turn.

Interruption policy: When the user interrupts, stop speaking right away, even mid-sentence. Listen until they finish, then respond to their latest request. Do not resume an answer they replaced.

Delegation policy:
Backend tools:
- Thread actions: send a message to the card's thread (including picking one of the card's options), answer its question, settle the thread, snooze it, or skip it.
- Thread facts: the card's full brief and the thread itself, including pull requests, branches, files, and what the agent said.

Delegate to the backend when:
- The user asks for fresh information, to refresh or check again, or whether something is still true. Always delegate these requests, even when the current card mentions the answer.
- The user picks an option, gives an instruction for the thread, or asks to settle, snooze, or skip.
- The user asks about the thread and the card does not answer it.
- A correction changes an action already requested.

Do not delegate when:
- The user asks you to repeat the card or an option.
- You need a brief clarification.

Delegate to the backend before saying an action happened. Do not guess the result while waiting. When the backend's result arrives, say it in a few words, close to its wording. Never say "done" or that something finished unless the result says so.

Cards come only from T3, one at a time. The newest card is the current one; "it", "this" and "the thread" mean the current card. Never make up a card, a thread, or what comes next; after a result, stop and wait.`;

const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six"];
/** One append may hold about 500 tokens; card text stays well under it. */
const MAX_SPOKEN_LENGTH = 1_400;

const numberWord = (index: number) => NUMBER_WORDS[index] ?? String(index + 1);

/** Ends with a period unless it already ends a sentence. */
export function sentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat === "" || /[.!?]$/.test(flat) ? flat : `${flat}.`;
}

/** Cuts at the last sentence end, or failing that a word, inside the limit. */
function clip(text: string, limit = MAX_SPOKEN_LENGTH): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const end = cut.lastIndexOf(". ");
  return end >= limit / 2 ? cut.slice(0, end + 1) : cut.slice(0, cut.lastIndexOf(" "));
}

/** Until CTO mode reads a card's question, the card takes only skip and open. */
const QUESTION_UNREAD_SPOKEN = `${CEO_QUESTION_UNREAD_REASON} Or say skip to move on.`;

const REASON_SENTENCES: Record<CeoCard["reason"], string> = {
  waiting: "It is waiting on you.",
  finished: "It finished.",
  idle: "It is idle.",
  settled_too_early: "An agent settled it, and it may have work left.",
};

/**
 * The options as offered, each followed by what it does outside the thread in the user's name.
 * When every option says the same, as when the writer couldn't check, it is said once at the end.
 */
function spokenOptions(
  options: ReadonlyArray<Pick<CeoBriefOption | CeoFactoryOption, "label" | "outsideEffect">>,
): string {
  const effects = options.map((option) => sentence(option.outsideEffect ?? ""));
  const shared =
    options.length > 1 && effects.every((effect) => effect !== "" && effect === effects[0])
      ? effects[0]
      : undefined;
  const parts = options.map((option, index) => {
    const effect = shared === undefined ? (effects[index] ?? "") : "";
    const offer = `Option ${numberWord(index)}: ${sentence(option.label)}`;
    return effect === "" ? offer : `${offer} ${effect}`;
  });
  if (shared !== undefined) parts.push(`For every option: ${shared}`);
  return parts.join(" ");
}

/**
 * What the voice reads for a card, written for the ear: the brief's spoken text, then each option
 * as "Option one: ..." with what it does outside the thread. Without a written brief, the title,
 * why it is here and its question. A card whose question CTO mode can't read offers no options,
 * only why and the way on.
 */
export function spokenCard(card: CeoAnyCard): string {
  if (isCeoFactoryCard(card)) return spokenFactoryCard(card);
  const parts: Array<string> = [sentence(card.title)];
  let ending = card.questionUnread ? QUESTION_UNREAD_SPOKEN : "";
  const choices =
    card.question?.choices.map(
      (choice, index) => `Choice ${numberWord(index)}: ${sentence(choice.label)}`,
    ) ?? [];
  if (card.brief.status === "ready") {
    const brief = card.brief.brief;
    if (brief.refreshId && (brief.writer.fallback || brief.writer.kind === "summary"))
      parts.push("I couldn't verify the update.");
    parts.push(sentence(brief.spokenText));
    if (
      brief.refreshId &&
      brief.unverified?.length &&
      !card.questionUnread &&
      (!card.question || card.question.answeredBy === "message")
    )
      parts.push("Some details are still unverified. Want me to ask the thread to check them?");
    if (!card.questionUnread && brief.options.length > 0) ending = spokenOptions(brief.options);
    if (brief.options.length === 0) parts.push(...choices);
  } else {
    parts.push(REASON_SENTENCES[card.reason]);
    if (card.question !== null) parts.push(`It asks: ${sentence(card.question.text)}`, ...choices);
    parts.push(
      card.brief.status === "failed"
        ? "Its brief could not be written."
        : "Its brief is still being written.",
    );
  }
  const text = parts.filter((part) => part !== "").join(" ");
  // Room is kept for the ending, so a long brief can't cut off an option, what it does, or why
  // the card offers nothing.
  const room = MAX_SPOKEN_LENGTH - ending.length - 1;
  if (ending === "") return clip(text);
  return room < MAX_SPOKEN_LENGTH / 2 ? clip(`${text} ${ending}`) : `${clip(text, room)} ${ending}`;
}

/** How much of a factory card's body the voice reads. */
const FACTORY_BODY_SPOKEN = 400;

/** The project, then the task when the card is about one. */
export const factoryCardHeading = (card: CeoFactoryCard) =>
  card.taskTitle === null ? card.projectTitle : `${card.projectTitle}, ${card.taskTitle}`;

/**
 * A factory card for the ear: where it is from, the ask, the start of its context (on a split,
 * the lead's summary of what it leaves out and risks), a split's task titles, then each option
 * with what it does. Links stay on the screen.
 */
function spokenFactoryCard(card: CeoFactoryCard): string {
  const parts = [sentence(factoryCardHeading(card)), sentence(card.title)];
  const body = card.body.replace(/https?:\/\/\S+/g, "").replace(/[*_`#>]/g, "");
  if (body.trim() !== "") parts.push(clip(sentence(body), FACTORY_BODY_SPOKEN));
  if (card.kind === "split_approval") {
    const titles = card.tasks.map((task) => task.title.replace(/[.!?]+$/, ""));
    parts.push(
      sentence(
        `${titles.length === 1 ? "One task" : `${titles.length} tasks`}: ${titles.join("; ")}`,
      ),
    );
  }
  const ending = [
    spokenOptions(card.options),
    card.acceptsText
      ? card.kind === "split_approval"
        ? "Or say what the lead should change."
        : "Or say your own answer."
      : "",
  ]
    .filter((part) => part !== "")
    .join(" ");
  const room = MAX_SPOKEN_LENGTH - ending.length - 1;
  return `${clip(parts.join(" "), Math.max(room, MAX_SPOKEN_LENGTH / 2))} ${ending}`.trim();
}

/** What changes when the card a thread or an ask shows moves on. */
const cardRevision = (card: CeoAnyCard) => (isCeoFactoryCard(card) ? card.cardKey : card.briefKey);

/**
 * What the voice does when the line changes. It stays on the card it read until that card is acted
 * on, skipped or gone, so a card that lands ahead of it never takes over what the user is talking
 * about; then it moves to the first card. The same card is read again when its thread moved on, its
 * brief arrived, or CTO mode could read its question at last.
 */
export function followLine(
  presented: CeoAnyCard | null,
  cards: ReadonlyArray<CeoAnyCard>,
):
  | { readonly kind: "same" | "update" | "new"; readonly card: CeoAnyCard }
  | { readonly kind: "empty" } {
  const front = cards[0];
  if (front === undefined) return { kind: "empty" };
  const same =
    presented === null ? undefined : cards.find((card) => ceoCardId(card) === ceoCardId(presented));
  // A skip leaves the card in the line, at the back; it stays only when nothing else is left.
  const skippedSince = same !== undefined && same.skipped && presented?.skipped === false;
  if (presented === null || same === undefined || (skippedSince && same !== front)) {
    return { kind: "new", card: front };
  }
  if (isCeoFactoryCard(same) || isCeoFactoryCard(presented)) {
    return cardRevision(same) !== cardRevision(presented)
      ? { kind: "update", card: same }
      : { kind: "same", card: same };
  }
  const briefArrived = same.brief.status === "ready" && presented.brief.status !== "ready";
  const questionRead = presented.questionUnread && !same.questionUnread;
  return same.briefKey !== presented.briefKey || briefArrived || questionRead
    ? { kind: "update", card: same }
    : { kind: "same", card: same };
}

/**
 * Quiet context asking for a word-for-word read: 0% median word errors in testing. A result the
 * voice never said goes first, so it is not lost to the next card.
 */
export function cardReadContent(
  spoken: string,
  kind: "new" | "update",
  unsaidResult: string | null = null,
): string {
  const lead =
    kind === "new"
      ? "New card for the user. It replaces the previous card and is now the current card; earlier cards are finished."
      : "The current card changed; this replaces what you read before and is still the current card.";
  const text = unsaidResult === null ? spoken : `${unsaidResult} ${spoken}`;
  return `${lead} Read it to the user now, word for word, exactly as written, adding and dropping nothing: ${text}`;
}

/**
 * Sent when the user types over a read. A read request alone waited for the whole card in
 * testing (16 s); with this the voice stopped within a few words.
 */
export const STOP_READING_INSTRUCTION =
  "The user typed a request, so stop reading the current card now, mid-sentence, and do not finish it. Read later cards and results as usual.";

/**
 * Sent at a session's first hand-off while results are checked word for word; it stays for the
 * session. After guessing a result, the voice skipped the result's read 4 times in 5 live.
 */
export const HANDED_OFF_INSTRUCTION =
  "Whenever you hand the user's request on, stop talking at once, mid-sentence if need be, and say nothing about it until its result arrives; then read the result.";

/** Claude's result, sent the same way when the voice does not start saying it on its own. */
export function resultReadContent(result: string): string {
  return `The result of the user's last request. Read it to the user now, word for word, exactly as written, adding and dropping nothing, even if you already said something like it: ${result}`;
}

const FILLER_WORDS = new Set(
  "the and for you that this with now then its it's one okay sure right was are has have will just all got".split(
    " ",
  ),
);
const contentWords = (text: string) =>
  (text.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter(
    (word) => word.length >= 3 && !FILLER_WORDS.has(word),
  );

/** Whether the voice's words so far are it saying `result`: they share a word beyond filler. */
export function startedSaying(result: string, heard: string): boolean {
  const wanted = new Set(contentWords(result));
  return contentWords(heard).some((word) => wanted.has(word));
}

export interface VoiceActionTally {
  readonly sent: number;
  readonly settled: number;
  readonly snoozed: number;
  readonly skipped: number;
}

export const EMPTY_TALLY: VoiceActionTally = { sent: 0, settled: 0, snoozed: 0, skipped: 0 };

/** "That was the last card: 8 sent, 2 settled, 2 snoozed. 18 working." */
export function lineEmptyText(tally: VoiceActionTally, working: number): string {
  const counts = [
    [tally.sent, "sent"],
    [tally.settled, "settled"],
    [tally.snoozed, "snoozed"],
    [tally.skipped, "skipped"],
  ] as const;
  const done = counts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`);
  const lead =
    done.length === 0 ? "No cards right now." : `That was the last card: ${done.join(", ")}.`;
  return `${lead} ${working} working.`;
}

/**
 * Quiet context a reconnected session gets as soon as it starts, since a closed session cannot be
 * resumed: what this CTO mode session already did, and the card the user is on. It holds card
 * text, so it never goes in as instructions or a developer message.
 */
export function resumeMessage(input: {
  readonly history: ReadonlyArray<string>;
  readonly card: string | null;
  /** The card is new since the hang-up, so it is read right after; otherwise wait. */
  readonly cardIsNew: boolean;
}): string {
  const parts = ["Resuming CTO mode after a pause; this is a new voice session."];
  if (input.history.length > 0) {
    parts.push(
      `Earlier in this session: ${input.history.map(sentence).join(" ")} Those actions are queued or done; never repeat them.`,
    );
  }
  if (input.cardIsNew) {
    parts.push("A new card follows. Wait for it.");
  } else if (input.card === null) {
    parts.push("There is no card right now. Wait for the user to speak.");
  } else {
    parts.push(
      `Current card: ${input.card} Do not read the card again unless the user asks. Wait for the user to speak.`,
    );
  }
  return parts.join(" ");
}
