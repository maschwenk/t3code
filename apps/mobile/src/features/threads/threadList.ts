import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadListRowsAreEqual,
  type ThreadListRowItem as SharedThreadListRowItem,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  resolveSnoozePresets,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadLoadEntry } from "@t3tools/contracts/resourceTelemetry";
import type { SidebarSectionKey, SnoozePresetSetting } from "@t3tools/contracts/settings";
import { mSource, msg, part as gtPart, plural } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { threadLoadAccessibilityLabel } from "./threadLoadPresentation";

type SharedRowItem = SharedThreadListRowItem<PendingNewTask>;

/** Labels the pinned and active rows when a section is ordered above them. */
export interface ThreadListActiveSectionListItem {
  readonly type: "list-active-section";
  readonly key: "list-active-section";
}

/** Pages in more settled threads; it follows the settled rows wherever that section sits. */
export interface ThreadListShowMoreListItem {
  readonly type: "list-show-more";
  readonly key: "list-show-more";
  readonly hiddenCount: number;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed";
}

export type ThreadListRowItem =
  | SharedRowItem
  | ThreadListActiveSectionListItem
  | ThreadListShowMoreListItem;

export function threadListItemsAreEqual(
  previous: ThreadListRowItem,
  item: ThreadListRowItem,
): boolean {
  if (item.type === "list-active-section") return previous.type === "list-active-section";
  if (item.type === "list-show-more") {
    return (
      previous.type === "list-show-more" &&
      previous.hiddenCount === item.hiddenCount &&
      previous.state === item.state
    );
  }
  return (
    previous.type !== "list-active-section" &&
    previous.type !== "list-show-more" &&
    threadListRowsAreEqual(previous, item)
  );
}

function shelfSection(row: SharedRowItem): SidebarSectionKey | null {
  if (row.type === "list-working-shelf") return "working";
  if (row.type === "list-snoozed-shelf") return "snoozed";
  if (row.type === "list-settled-shelf") return "settled";
  return null;
}

/**
 * Puts the shared layout's rows in the user's section order. The layout lists unsent tasks, then
 * the pinned and active rows, then each shelf under its header; unsent tasks lead every order.
 */
export function arrangeThreadListSections(input: {
  readonly rows: ReadonlyArray<SharedRowItem>;
  readonly sectionOrder: readonly SidebarSectionKey[];
  readonly settledShelfExpanded: boolean;
  /** Settled threads past the shelf's page; an expanded shelf ends with a "Show more" row. */
  readonly hiddenSettledCount: number;
}): ThreadListRowItem[] {
  const pending: ThreadListRowItem[] = [];
  const sections: Record<SidebarSectionKey, ThreadListRowItem[]> = {
    active: [],
    working: [],
    snoozed: [],
    settled: [],
  };
  let section: SidebarSectionKey = "active";
  for (const row of input.rows) {
    section = shelfSection(row) ?? section;
    (row.type === "list-pending" ? pending : sections[section]).push(row);
  }
  if (sections.settled.length > 0 && input.settledShelfExpanded && input.hiddenSettledCount > 0) {
    sections.settled.push({
      type: "list-show-more",
      key: "list-show-more",
      hiddenCount: input.hiddenSettledCount,
    });
  }
  const result = [...pending];
  for (const key of input.sectionOrder) {
    if (key === "active" && sections.active.length > 0 && result.length > pending.length) {
      result.push({ type: "list-active-section", key: "list-active-section" });
    }
    result.push(...sections[key]);
  }
  // The last unsent task drops its divider when a section heading now follows it.
  const lastPending = pending.at(-1);
  if (
    lastPending?.type === "list-pending" &&
    lastPending.showTrailingDivider &&
    result[pending.length]?.type !== "list-thread"
  ) {
    result[pending.length - 1] = { ...lastPending, showTrailingDivider: false };
  }
  return result;
}

/** Stamps the Show more row's load state without rebuilding every other row. */
export function withThreadListShowMoreState(
  items: ThreadListRowItem[],
  state: ThreadListShowMoreListItem["state"],
): ThreadListRowItem[] {
  if (state === undefined) return items;
  return items.map((item) => (item.type === "list-show-more" ? { ...item, state } : item));
}

export function resolveThreadListSnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, settings ? { presets: settings } : {}, resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

export function threadListShowMoreAccessibilityLabel(
  hiddenCount: number,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`${plural(
      { count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) },
      {
        one: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled thread`,
        other: gtPart`Show ${{ count: Math.min(hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT) }} more settled threads`,
      },
    )}`,
  );
}

export function threadListRowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: ThreadListVariant;
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly load: ThreadLoadEntry | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = mSource,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  // Leaves out empty parts, such as a ready row's time label while its Done is hidden.
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.load ? threadLoadAccessibilityLabel(input.load, resolve) : null,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter(Boolean)
    .join(", ");
}
