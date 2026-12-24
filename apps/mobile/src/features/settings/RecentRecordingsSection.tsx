import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { voiceRecordingStore } from "../voice-input/voiceRecordingStore";
import type { KeptRecording } from "../voice-input/voiceRecordings";
import { SettingsSection } from "./components/SettingsSection";

function formatLength(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Every recording the phone still keeps, newest first, with Transcribe again and Copy text. */
export function RecentRecordingsSection() {
  const gt = useGT();
  // The voice session reads the saved recordings when it is created.
  const { session } = useAtomValue(voiceInputAtom);
  const recordings = useSyncExternalStore(
    voiceRecordingStore.subscribe,
    voiceRecordingStore.getSnapshot,
  );
  const dictating = useSyncExternalStore(session.subscribe, () =>
    voiceInputBlocksSubmission(session.getSnapshot().state),
  );
  const [transcribing, setTranscribing] = useState<string | null>(null);

  const transcribeAgain = (recording: KeptRecording) => {
    setTranscribing(recording.id);
    session
      .transcribeAgain(recording.id, new AbortController().signal)
      .then(
        (text) => {
          if (!text) Dialog.alert(gt`No speech was detected.`);
        },
        (error: unknown) =>
          Dialog.alert(
            gt`Could not transcribe this recording.`,
            error instanceof Error ? error.message : undefined,
          ),
      )
      .finally(() => setTranscribing(null));
  };
  const remove = (recording: KeptRecording) =>
    Dialog.confirm({
      title: gt`Delete this recording?`,
      message: recording.text
        ? gt`Its audio and text are removed from this device.`
        : gt`It hasn't been transcribed, and its audio is removed from this device.`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () => voiceRecordingStore.remove(recording.id),
    });

  return (
    <SettingsSection
      title={gt`Recent recordings`}
      footer={gt`Your last 10 recordings stay on this device for a day. One that wasn't transcribed stays until you transcribe or delete it, for up to a week.`}
    >
      {recordings.length === 0 ? (
        <Text textRole="body" className="px-4 py-3 text-foreground-muted">
          {gt`No recordings in the last day.`}
        </Text>
      ) : (
        recordings.map((recording, index) => (
          <RecordingRow
            key={recording.id}
            recording={recording}
            separated={index > 0}
            transcribing={transcribing === recording.id}
            canTranscribe={!dictating && transcribing === null}
            onTranscribe={() => transcribeAgain(recording)}
            onCopy={() => {
              if (recording.text) void tryCopyTextWithHaptic(recording.text, { target: "text" });
            }}
            onDelete={() => remove(recording)}
          />
        ))
      )}
    </SettingsSection>
  );
}

function RecordingRow(props: {
  readonly recording: KeptRecording;
  readonly separated: boolean;
  readonly transcribing: boolean;
  readonly canTranscribe: boolean;
  readonly onTranscribe: () => void;
  readonly onCopy: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const { recording } = props;
  const when = formatMessageTimestamp(new Date(recording.startedAt).toISOString());
  const title =
    recording.recordedMs === null ? when : `${when} · ${formatLength(recording.recordedMs)}`;
  const outcome = {
    recording: gt({ context: "voice recording status" })`Recording`,
    transcribing: gt({ context: "voice input status" })`Transcribing`,
    closed: gt`Not transcribed: the app closed`,
    transcribed: gt`Transcribed again`,
    inserted: gt`Added to the draft`,
    failed: gt`Not transcribed`,
    empty: gt`No speech detected`,
    "draft-unavailable": gt`Not added: the draft was gone`,
    cancelled: gt({ context: "voice recording status" })`Cancelled`,
    interrupted: gt`Not transcribed: recording was interrupted`,
  }[recording.status];
  // Its text never landed and the person has not let it go.
  const waiting =
    recording.resolvedAt === null &&
    recording.status !== "recording" &&
    recording.status !== "transcribing";
  const detail = recording.text ?? recording.message;
  const actions: MenuAction[] = [
    {
      id: "transcribe",
      title: gt`Transcribe again`,
      image: "arrow.clockwise",
      attributes: { disabled: !props.canTranscribe },
    },
    ...(recording.text ? [{ id: "copy", title: gt`Copy text`, image: "doc.on.doc" }] : []),
    { id: "delete", title: gt`Delete`, image: "trash", attributes: { destructive: true } },
  ];
  const optionsLabel = gt`Recording from ${{ time: when }} options`;
  return (
    <View
      className={cn(
        "min-h-16 flex-row items-center gap-3 px-4 py-3",
        props.separated && "border-t border-border-subtle",
      )}
    >
      <View className="min-w-0 shrink grow gap-0.5">
        <Text textRole="body" className="text-foreground" numberOfLines={1}>
          {title}
        </Text>
        <Text
          textRole="footnote"
          className={waiting ? "text-danger-foreground" : "text-foreground-muted"}
          numberOfLines={1}
        >
          {outcome}
        </Text>
        {detail ? (
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {detail}
          </Text>
        ) : null}
      </View>
      {props.transcribing ? (
        <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
      ) : (
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={optionsLabel}
          title={title}
          actions={actions}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "transcribe") props.onTranscribe();
            else if (nativeEvent.event === "copy") props.onCopy();
            else if (nativeEvent.event === "delete") props.onDelete();
          }}
        >
          <ControlPill icon="ellipsis" accessibilityLabel={optionsLabel} />
        </Menu>
      )}
    </View>
  );
}
