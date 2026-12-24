import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Progress } from "../../components/ui/Progress";
import { DEFAULT_DICTATION_STYLE, type DictationStyle } from "../../lib/dictationStyle";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  CLEANUP_MODEL_DOWNLOAD_BYTES,
  dictationCleanup,
  type DictationCleanupModule,
} from "../../native/dictationCleanup";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

const size = formatBytes(CLEANUP_MODEL_DOWNLOAD_BYTES);

const cleanupModelAtom = Atom.make((get) => {
  if (!dictationCleanup) return null;
  const subscription = dictationCleanup.addListener("onCleanupModel", (status) =>
    get.setSelf(status),
  );
  get.addFinalizer(() => subscription.remove());
  return dictationCleanup.getCleanupModel();
});

function download(native: DictationCleanupModule) {
  native.downloadCleanupModel().catch(async (error: unknown) => {
    const m = await getMessages();
    Dialog.alert(
      m(msg("Could not download the cleanup model")),
      error instanceof Error ? error.message : String(error),
    );
  });
}

/** How dictated text is cleaned up (Hex's styles), and the English cleanup model. iOS only. */
export function DictationCleanupSection() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const model = useAtomValue(cleanupModelAtom);
  if (!dictationCleanup || !model || !AsyncResult.isSuccess(preferences)) return null;
  const native = dictationCleanup;
  const style = preferences.value.dictationStyle ?? DEFAULT_DICTATION_STYLE;
  const styles: ReadonlyArray<{ style: DictationStyle; label: string; description: string }> = [
    {
      style: "polished",
      label: gt({ context: "dictation style" })`Polished`,
      description: gt`Full sentences, fillers trimmed`,
    },
    {
      style: "casual",
      label: gt({ context: "dictation style" })`Casual`,
      description: gt`Texting: lowercase start, no final period`,
    },
    {
      style: "notes",
      label: gt({ context: "dictation style" })`Notes`,
      description: gt`Short lines, a list for several items`,
    },
    {
      style: "verbatim",
      label: gt({ context: "dictation style" })`Verbatim`,
      description: gt`Exact words from the speech model`,
    },
  ];

  return (
    <>
      <SettingsSection title={gt`Dictation style`}>
        {styles.map((choice, index) => (
          <ListChoiceRow
            key={choice.style}
            label={choice.label}
            description={choice.description}
            selected={style === choice.style}
            separated={index > 0}
            onPress={() => void savePreferences({ dictationStyle: choice.style })}
          />
        ))}
        {model.state === "downloading" ? (
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="xmark"
              label={
                model.phase === "compiling"
                  ? gt`Setting up the cleanup model`
                  : gt`Downloading the cleanup model`
              }
              description={gt`${{ percent: Math.round(model.progress * 100) }}% · ${{ size }} download · Tap to cancel`}
              onPress={() => native.cancelCleanupModelDownload()}
            />
            <Progress
              className="bg-grouped-card px-4 pb-3"
              value={model.progress}
              label={gt`Cleanup model download progress`}
            />
          </View>
        ) : model.state === "ready" ? (
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Delete the cleanup model`}
              description={gt`Frees ${{ size }} on this device`}
              onPress={() =>
                Dialog.confirm({
                  title: gt`Delete the cleanup model?`,
                  message: gt`English dictation still drops “um” and “uh” and writes numbers, lists and punctuation, but keeps repeated words and fillers like “you know”. It downloads again only when you tap Download.`,
                  confirmText: gt({ context: "verb, deletes a speech model" })`Delete`,
                  destructive: true,
                  onConfirm: () =>
                    void native.deleteCleanupModel().catch(async (error: unknown) => {
                      const m = await getMessages();
                      Dialog.alert(
                        m(msg("Could not delete the cleanup model")),
                        error instanceof Error ? error.message : String(error),
                      );
                    }),
                })
              }
            />
          </View>
        ) : (
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="tray.and.arrow.down"
              label={gt`Download the cleanup model`}
              description={gt`${{ size }} · Removes repeated words and fillers like “you know” in English`}
              onPress={() => download(native)}
            />
          </View>
        )}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Applies to every dictation, on this device or from an environment. Spoken punctuation, lists and numbers become marks, lines and digits. The cleanup model downloads once by itself and runs on this device, in English only.`}
      </Text>
    </>
  );
}
