import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg, useGT } from "gt-react-native";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Progress } from "../../components/ui/Progress";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  PARAKEET_V2_DOWNLOAD_BYTES,
  parakeetV2,
  type ParakeetV2Module,
} from "../../native/parakeet";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { parakeetV2ModelAtom } from "../voice-input/dictationEngine";
import { SettingsSection } from "./components/SettingsSection";

const size = formatBytes(PARAKEET_V2_DOWNLOAD_BYTES);

function download(native: ParakeetV2Module) {
  native.downloadParakeetV2Model().catch(async (error: unknown) => {
    const m = await getMessages();
    Dialog.alert(
      m(msg("Could not download Parakeet")),
      error instanceof Error ? error.message : String(error),
    );
  });
}

/**
 * Parakeet V2 for English, on this device. Turning it on downloads it once, over any connection;
 * once it is ready, English dictation uses it whatever "Transcribe on" says, and other languages
 * (or a recording it can't read) keep going to `destination`.
 */
export function EnglishVoiceModelSection(props: { readonly destination: string | null }) {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const model = useAtomValue(parakeetV2ModelAtom);
  if (!parakeetV2 || !model || !AsyncResult.isSuccess(preferences)) return null;
  const native = parakeetV2;
  const enabled = preferences.value.parakeetV2English === true;
  const ready = model.state === "ready";

  const description = !enabled
    ? gt`Uses Parakeet V2, a ${{ size }} download. Recordings stay on this device.`
    : !ready
      ? gt`Until Parakeet V2 is ready, English goes where other languages do.`
      : props.destination
        ? `${gt`Parakeet V2 reads English here.`} ${gt`Other languages go to ${{ destination: props.destination }}.`}`
        : gt`Parakeet V2 reads English here.`;

  return (
    <SettingsSection title={gt({ context: "dictation language" })`English`}>
      <ListToggleRow
        label={gt`Transcribe English on this device`}
        description={description}
        value={enabled}
        onValueChange={(value) => {
          void savePreferences({ parakeetV2English: value });
          if (value && model.state === "missing") download(native);
          if (!value && model.state === "downloading") native.cancelParakeetV2ModelDownload();
        }}
      />
      {enabled && model.state === "downloading" ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="xmark"
            label={model.phase === "compiling" ? gt`Setting up Parakeet` : gt`Downloading Parakeet`}
            description={
              model.phase === "compiling"
                ? gt`${{ percent: Math.round(model.progress * 100) }}% · Optimizing for this device, a few minutes · Tap to cancel`
                : gt`${{ percent: Math.round(model.progress * 100) }}% · ${{ size }} download · Tap to cancel`
            }
            onPress={() => native.cancelParakeetV2ModelDownload()}
          />
          <Progress
            className="bg-grouped-card px-4 pb-3"
            value={model.progress}
            label={gt`Parakeet download progress`}
          />
        </View>
      ) : null}
      {enabled && model.state === "missing" ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="tray.and.arrow.down"
            label={gt`Download Parakeet`}
            description={gt`${{ size }} · Stays on this device`}
            onPress={() => download(native)}
          />
        </View>
      ) : null}
      {enabled && model.state === "set-aside" ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="arrow.clockwise"
            label={gt`Try Parakeet V2 again`}
            description={gt`It stopped ${{ product: "T3 Code" }} twice while loading.`}
            onPress={() => native.retryParakeetV2Model()}
          />
        </View>
      ) : null}
      {model.state === "ready" || model.state === "set-aside" ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Delete Parakeet`}
            description={gt`Frees ${{ size }} on this device`}
            onPress={() =>
              Dialog.confirm({
                title: gt`Delete Parakeet?`,
                confirmText: gt({ context: "verb, deletes a speech model" })`Delete`,
                destructive: true,
                onConfirm: () =>
                  void native.deleteParakeetV2Model().catch(async (error: unknown) => {
                    const m = await getMessages();
                    Dialog.alert(
                      m(msg("Could not delete Parakeet")),
                      error instanceof Error ? error.message : String(error),
                    );
                  }),
              })
            }
          />
        </View>
      ) : null}
    </SettingsSection>
  );
}
