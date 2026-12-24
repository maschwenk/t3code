import { useAtomValue } from "@effect/atom-react";
import { threadLoadEntry, type ThreadLoadEntry } from "@t3tools/contracts/resourceTelemetry";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { getMessages, useMessages } from "gt-react-native";
import { Fragment } from "react";
import { Pressable, Text as RNText } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import {
  threadLoadAccessibilityLabel,
  threadLoadBreakdown,
  threadLoadBreakdownMessage,
  threadLoadBadgeParts,
} from "./threadLoadPresentation";

/** Set while the server flags the thread, with its subagents, as over a CPU, memory or spend floor. */
export function useThreadLoadEntry(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadLoadEntry | null {
  // Selects the server's own entry, so only flagged rows re-render on a new sample.
  const entry = useAtomValue(environmentServerConfigsAtom, (configs) =>
    threadLoadEntry(configs.get(environmentId)?.threadLoad, threadId),
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  return connected ? entry : null;
}

export async function showThreadLoadBreakdown(
  environmentId: EnvironmentId,
  entry: ThreadLoadEntry,
) {
  const m = await getMessages();
  const titleOf = (threadId: ThreadId) =>
    appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId }))
      ?.title ?? null;
  const breakdown = threadLoadBreakdown(entry, titleOf, m);
  Dialog.alert(breakdown.title, threadLoadBreakdownMessage(breakdown, m));
}

/** Left running and the CPU, memory or API-rate spend floors the thread crossed, in warning color. */
export function ThreadLoadBadge(props: {
  readonly entry: ThreadLoadEntry;
  readonly textClassName: string;
  readonly emphasisClassName: string;
  /** Makes the badge a button; the settings preview leaves it inert. */
  readonly onPress?: (() => void) | undefined;
}) {
  const messages = useMessages();
  const parts = threadLoadBadgeParts(props.entry, messages);
  const text = (
    <Text className={cn("shrink text-xs", props.textClassName)} numberOfLines={1}>
      {parts.map((part, index) => (
        <Fragment key={part.kind}>
          {index > 0 ? " · " : null}
          {/* Plain spans inherit the badge's color; AppText would reset it. */}
          <RNText className={part.emphasized ? props.emphasisClassName : undefined}>
            {part.text}
          </RNText>
        </Fragment>
      ))}
    </Text>
  );
  const { onPress } = props;
  return onPress ? (
    <Pressable
      // Padding cancelled by negative margin grows the touch target into the row padding
      // without moving the badge.
      className="-m-2.5 min-w-0 shrink flex-row items-center p-2.5"
      accessibilityRole="button"
      accessibilityLabel={threadLoadAccessibilityLabel(props.entry, messages)}
      onPress={onPress}
      // Handle long-press so opening the iOS row menu cannot also open the breakdown on release.
      onLongPress={() => undefined}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {text}
    </Pressable>
  ) : (
    text
  );
}
