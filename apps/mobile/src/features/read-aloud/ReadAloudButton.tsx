import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react-native";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { Pressable } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { readAloudButtonAction, type ReadAloudHighlight } from "@t3tools/client-runtime/read-aloud";
import { readAloudController, warmReadAloud } from "./playback";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Haptics from "expo-haptics";
import { mobilePreferencesAtom } from "../../state/preferences";
import { readAloudConnectionAtom } from "../voice-input/voiceDestination";
import { stopReadAloud, toggleReadAloud, useReadingAloud } from "./readAloud";
import { usesThreadVoice } from "./useReadAloudSettings";

/**
 * The block and word being read in message `id` (the button's id), as markdown ranges of the
 * text that message renders plus text cues, or null while another message or none is read.
 */
export function useReadAloudHighlight(id: string): ReadAloudHighlight | null {
  return useSyncExternalStore(readAloudController.subscribeHighlight, () => {
    const highlight = readAloudController.getHighlight();
    return highlight?.id === id ? highlight : null;
  });
}

/** Shows `title` and the error when reading message `id` failed. */
export function alertReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error") Dialog.alert(title, result.error);
}

type ReadAloudButtonProps = {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly scope: string;
  readonly text: string;
  readonly buttonSize: number;
  readonly iconSize: number;
  /** The reply's host's `windowsDrivePaths` capability. */
  readonly windowsDrivePaths: boolean | undefined;
};

export function ReadAloudButton(props: ReadAloudButtonProps) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return null;
  if (usesThreadVoice(preferences.value)) return <EnvironmentReadAloudButton {...props} />;
  const settings = preferences.value.readAloud;
  if (!settings || settings.provider === "off") return null;
  return <ConfiguredReadAloudButton {...props} settings={settings} />;
}

function EnvironmentReadAloudButton(props: ReadAloudButtonProps) {
  const gt = useGT();
  const speaking = useReadingAloud(props.scope, props.id);
  const prepared = useAtomValue(readAloudConnectionAtom(props.environmentId));
  if (!prepared && !speaking) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={speaking ? gt`Stop reading aloud` : gt`Read aloud`}
      accessibilityState={{ selected: speaking }}
      hitSlop={8}
      className="items-center justify-center active:opacity-50"
      style={{ width: props.buttonSize, height: props.buttonSize }}
      onPress={() => {
        void Haptics.selectionAsync();
        if (prepared) toggleReadAloud(props.scope, props.id, props.text, prepared);
        else stopReadAloud(props.scope);
      }}
    >
      <SymbolView
        name={speaking ? "stop.fill" : "speaker.wave.2"}
        size={props.iconSize}
        tintColorClassName={speaking ? "accent-foreground" : "accent-foreground-secondary"}
      />
    </Pressable>
  );
}

function ConfiguredReadAloudButton({
  id,
  text,
  buttonSize,
  iconSize,
  windowsDrivePaths,
  settings,
}: ReadAloudButtonProps & { readonly settings: ReadAloudSettings }) {
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while replies are on screen hides its startup from the first click.
  useEffect(() => warmReadAloud(settings), [settings]);
  const gt = useGT();
  const reading = action !== "read";
  const label =
    action === "cancel"
      ? gt`Cancel speech generation`
      : action === "stop"
        ? gt`Stop reading`
        : action === "resume"
          ? gt`Resume reading`
          : gt`Read aloud`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: reading }}
      className="items-center justify-center"
      style={{ width: buttonSize, height: buttonSize }}
      onPress={async () => {
        await readAloudController.toggle(id, text, settings, { windowsDrivePaths });
        alertReadAloudError(id, gt`Could not read aloud`);
      }}
    >
      {/* The same speaker as web; the player above the composer shows what is being read. */}
      <SymbolView
        name="speaker.wave.2"
        size={iconSize}
        tintColorClassName={reading ? "accent-foreground" : "accent-foreground-secondary"}
      />
    </Pressable>
  );
}
