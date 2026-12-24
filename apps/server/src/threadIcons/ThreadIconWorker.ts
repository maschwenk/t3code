import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadIcon } from "@t3tools/contracts/threadIcon";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { isPlaceholderThreadTitle } from "../orchestration-v2/placeholderThreadTitle.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  AVOID_EMOJI_LIMIT,
  parseThreadIconAnswer,
  pickThreadIconColor,
  threadIconCandidates,
} from "./threadIconPick.ts";

// A pass reads every open thread's shell, so it runs often only while threads need icons.
const BUSY_INTERVAL = Duration.seconds(10);
const IDLE_INTERVAL = Duration.minutes(1);
// Sequential picks per pass: a backfill of a few hundred open threads takes minutes without
// crowding other text generation.
const PICKS_PER_PASS = 3;
const RETRY_AFTER = Duration.minutes(30);
const PICK_TIMEOUT = Duration.seconds(45);

type IconShell = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "lineage"
  | "delegatedFrom"
  | "archivedAt"
  | "deletedAt"
  | "settledOverride"
  | "titleRegeneration"
  | "icon"
  | "iconSetBy"
  | "createdAt"
>;

const isOpenListedThread = (thread: IconShell): boolean =>
  thread.archivedAt === null &&
  thread.deletedAt === null &&
  thread.settledOverride !== "settled" &&
  isListedThreadLineage(thread.lineage) &&
  !isDelegatedAppThread(thread);

/**
 * Open, listed threads nobody has given an icon, with a title worth reading, newest first.
 * A thread whose pick failed waits `RETRY_AFTER` before the next try.
 */
export function threadsDueForIcon(
  threads: ReadonlyArray<IconShell>,
  nowMs: number,
  failedAtMs: ReadonlyMap<ThreadId, number> = new Map(),
): ReadonlyArray<IconShell> {
  return threads
    .filter((thread) => {
      const title = thread.title.trim();
      const failedAt = failedAtMs.get(thread.id);
      return (
        isOpenListedThread(thread) &&
        thread.icon == null &&
        thread.iconSetBy == null &&
        !thread.titleRegeneration &&
        title.length > 0 &&
        title !== "New thread" &&
        !isPlaceholderThreadTitle(title) &&
        (failedAt === undefined || nowMs - failedAt >= Duration.toMillis(RETRY_AFTER))
      );
    })
    .sort(
      (left, right) =>
        DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
    );
}

/** Icons the user sees on other open threads, which a new pick should differ from. */
function threadIconsInUse(
  threads: ReadonlyArray<IconShell>,
  exceptThreadId: ThreadId,
): ThreadIcon[] {
  return threads.flatMap((thread) =>
    thread.id !== exceptThreadId && thread.icon != null && isOpenListedThread(thread)
      ? [thread.icon]
      : [],
  );
}

export const makePickPass = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const textGeneration = yield* TextGeneration.TextGeneration;
  // A restart forgets failures, which costs at most one extra try per thread.
  const failedAtMs = new Map<ThreadId, number>();

  const askForIcon = Effect.fn("ThreadIconWorker.askForIcon")(function* (
    thread: IconShell,
    inUse: ReadonlyArray<ThreadIcon>,
    mode: "icons" | "emoji",
  ) {
    const current = yield* settings.getSettings;
    const project = yield* projects.get(thread.projectId);
    if (Option.isNone(project)) return null;
    const base = {
      cwd: project.value.workspaceRoot,
      title: thread.title,
      modelSelection: resolveProjectSettings(current, thread.projectId).settings
        .textGenerationModelSelection,
    };
    if (mode === "icons") {
      const candidates = threadIconCandidates(
        thread.title,
        new Set(inUse.flatMap((icon) => (icon.kind === "phosphor" ? [icon.value] : []))),
      );
      const { icon: answer } = yield* textGeneration.pickThreadIcon({
        ...base,
        mode,
        candidates,
        avoid: [],
      });
      const pick = parseThreadIconAnswer(mode, answer, candidates);
      return pick === null
        ? null
        : ({
            kind: "phosphor",
            value: pick.value,
            color: pickThreadIconColor(inUse, pick.value, thread.id),
          } satisfies ThreadIcon);
    }
    const avoid = [
      ...new Set(inUse.flatMap((icon) => (icon.kind === "emoji" ? [icon.value] : []))),
    ].slice(0, AVOID_EMOJI_LIMIT);
    const ask = (rejected?: string) =>
      textGeneration
        .pickThreadIcon({
          ...base,
          mode,
          candidates: [],
          avoid,
          ...(rejected === undefined ? {} : { rejected }),
        })
        .pipe(Effect.map(({ icon }) => parseThreadIconAnswer(mode, icon, [])));
    const first = yield* ask();
    if (first === null || !avoid.includes(first.value)) {
      return first === null ? null : ({ kind: "emoji", value: first.value } satisfies ThreadIcon);
    }
    // One retry for a repeat; keep the repeat when the retry fails.
    const second = yield* ask(first.value).pipe(Effect.orElseSucceed(() => null));
    return { kind: "emoji", value: (second ?? first).value } satisfies ThreadIcon;
  });

  const pickOne = Effect.fn("ThreadIconWorker.pickOne")(function* (
    thread: IconShell,
    inUse: ReadonlyArray<ThreadIcon>,
    nowMs: number,
  ) {
    const mode = (yield* settings.getSettings).threadIcons;
    if (mode === "off") return null;
    const icon = yield* askForIcon(thread, inUse, mode).pipe(
      Effect.timeout(PICK_TIMEOUT),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread icon pick failed", { threadId: thread.id, cause }).pipe(
              Effect.as(null),
            ),
      ),
    );
    if (icon === null) {
      failedAtMs.set(thread.id, nowMs);
      return null;
    }
    // Turned off or switched style while the model answered: the next pass picks again.
    if ((yield* settings.getSettings).threadIcons !== mode) return null;
    // The orchestrator refuses it if an agent or person set an icon while this pick ran.
    yield* threads.dispatch({
      type: "thread.icon.set",
      commandId: CommandId.make(`thread-icon:auto:${thread.id}:${nowMs}`),
      threadId: thread.id,
      icon,
      setBy: "auto",
    });
    failedAtMs.delete(thread.id);
    return icon;
  });

  /** One pass; true when it found threads to pick for, so the next should come soon. */
  return Effect.fn("ThreadIconWorker.pass")(function* () {
    if ((yield* settings.getSettings).threadIcons === "off") return false;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const snapshot = yield* threads.getShellSnapshot({ location: "active", unsettledOnly: true });
    const due = threadsDueForIcon(snapshot.threads, nowMs, failedAtMs).slice(0, PICKS_PER_PASS);
    const picked: ThreadIcon[] = [];
    for (const thread of due) {
      const icon = yield* pickOne(
        thread,
        [...threadIconsInUse(snapshot.threads, thread.id), ...picked],
        nowMs,
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Thread icon write failed", { threadId: thread.id, cause }).pipe(
                Effect.as(null),
              ),
        ),
      );
      if (icon !== null) picked.push(icon);
    }
    return due.length > 0;
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const pass = yield* makePickPass;
    let wait = BUSY_INTERVAL;
    yield* forkParked(
      Effect.suspend(() => Effect.sleep(wait)).pipe(
        Effect.andThen(pass()),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Thread icon pass failed", { cause }).pipe(Effect.as(false)),
        ),
        Effect.tap((busy) =>
          Effect.sync(() => {
            wait = busy ? BUSY_INTERVAL : IDLE_INTERVAL;
          }),
        ),
        Effect.forever,
      ),
    );
  }),
);
