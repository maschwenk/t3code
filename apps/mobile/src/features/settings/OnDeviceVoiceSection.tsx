import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, useGT } from "gt-react-native";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Progress } from "../../components/ui/Progress";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { PARAKEET_DOWNLOAD_BYTES, parakeet, type ParakeetModule } from "../../native/parakeet";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

const size = formatBytes(PARAKEET_DOWNLOAD_BYTES);

const parakeetModelAtom = Atom.make((get) => {
  if (!parakeet) return null;
  const subscription = parakeet.addListener("onParakeetModel", (status) => get.setSelf(status));
  get.addFinalizer(() => subscription.remove());
  return parakeet.getParakeetModel();
});

function download(native: ParakeetModule) {
  native.downloadParakeetModel().catch(async (error: unknown) => {
    const m = await getMessages();
    Dialog.alert(
      m(msg("Could not download Parakeet")),
      error instanceof Error ? error.message : String(error),
    );
  });
}

/** The on-device engine choice. Only iOS builds with Parakeet offer one. */
export function OnDeviceVoiceSection(props: { readonly systemAvailable: boolean }) {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const model = useAtomValue(parakeetModelAtom);
  if (!parakeet || !model || !AsyncResult.isSuccess(preferences)) return null;
  const native = parakeet;
  const engine = preferences.value.onDeviceVoiceEngine ?? "system";

  const confirmDownload = (onConfirm?: () => void) =>
    Dialog.confirm({
      title: gt`Download Parakeet (${{ size }})?`,
      message: gt`${{ product: "T3 Code" }} downloads NVIDIA’s Parakeet speech model once, then transcribes on this device without a network connection.`,
      confirmText: gt({ context: "verb, downloads a speech model" })`Download`,
      onConfirm: () => {
        onConfirm?.();
        download(native);
      },
    });

  return (
    <SettingsSection title={gt`Engine on this device`}>
      <ListChoiceRow
        // oxlint-disable-next-line t3code/no-untranslated-copy -- speech engine vendor name
        label="Apple"
        description={
          props.systemAvailable
            ? gt`Built into iOS. Uses your preferred languages.`
            : gt`Needs iOS 26 or later on a supported device.`
        }
        selected={engine === "system"}
        onPress={() => void savePreferences({ onDeviceVoiceEngine: "system" })}
      />
      <ListChoiceRow
        // oxlint-disable-next-line t3code/no-untranslated-copy -- speech model name
        label="Parakeet"
        description={gt`NVIDIA Parakeet. 25 European languages, ${{ size }} download.`}
        selected={engine === "parakeet"}
        separated
        onPress={() => {
          if (engine === "parakeet") return;
          if (model.state === "missing")
            confirmDownload(() => void savePreferences({ onDeviceVoiceEngine: "parakeet" }));
          else void savePreferences({ onDeviceVoiceEngine: "parakeet" });
        }}
      />
      {model.state === "downloading" ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="xmark"
            label={model.phase === "compiling" ? gt`Setting up Parakeet` : gt`Downloading Parakeet`}
            description={
              model.phase === "compiling"
                ? gt`${{ percent: Math.round(model.progress * 100) }}% · Optimizing for this device, a few minutes · Tap to cancel`
                : gt`${{ percent: Math.round(model.progress * 100) }}% · ${{ size }} download · Tap to cancel`
            }
            onPress={() => native.cancelParakeetModelDownload()}
          />
          <Progress
            className="bg-grouped-card px-4 pb-3"
            value={model.progress}
            label={gt`Parakeet download progress`}
          />
        </View>
      ) : model.state === "ready" ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Delete Parakeet`}
            description={gt`Frees ${{ size }} on this device`}
            onPress={() =>
              Dialog.confirm({
                title: gt`Delete Parakeet?`,
                message:
                  engine === "parakeet"
                    ? gt`Dictation on this device stops until you download it again or choose Apple.`
                    : undefined,
                confirmText: gt({ context: "verb, deletes a speech model" })`Delete`,
                destructive: true,
                onConfirm: () =>
                  void native.deleteParakeetModel().catch(async (error: unknown) => {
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
      ) : engine === "parakeet" ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="tray.and.arrow.down"
            label={gt`Download Parakeet`}
            description={gt`${{ size }} · Stays on this device`}
            onPress={() => confirmDownload()}
          />
        </View>
      ) : null}
    </SettingsSection>
  );
}
