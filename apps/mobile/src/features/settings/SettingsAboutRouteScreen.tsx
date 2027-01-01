import { useAtomValue } from "@effect/atom-react";
import { storeReviewUrl } from "@t3tools/client-runtime/app-store";
import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useDeadlinePassed } from "../../lib/clock";
import {
  isIosFork,
  openTestFlight,
  useForkCheck,
  openStorePage,
  storePlatform,
  storeUpdateAtom,
} from "../app-store/storeUpdate";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  registerHiddenUpdateTap,
  runAppUpdateCheck,
} from "../updates/app-updates";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {isIosFork ? <ForkBuildSection /> : null}
        <AppSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function ForkBuildSection() {
  const gt = useGT();
  const locale = useFormattingLocale();
  const check = useForkCheck();
  const [release, setRelease] = useState(Application.ApplicationReleaseType.UNKNOWN);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the installed provisioning profile, independent of the OTA bundle
  useEffect(() => {
    void Application.getIosApplicationReleaseTypeAsync().then(setRelease, () => undefined);
  }, []);
  const unknown = gt`Unknown`;
  // The fork's only Apple distribution is internal TestFlight. The Mac re-signs for development.
  const source =
    release === Application.ApplicationReleaseType.DEVELOPMENT
      ? gt`Mac install`
      : release === Application.ApplicationReleaseType.APP_STORE
        ? "TestFlight"
        : unknown;
  const commit = process.env.EXPO_PUBLIC_T3CODE_COMMIT_SHA ?? unknown;
  const bundle = Updates.isEmbeddedLaunch ? gt`Built in` : gt`Over the air`;
  const checked = check
    ? new Date(check.checkedAt).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })
    : null;
  const rows = [
    [gt`Installed build`, Application.nativeBuildVersion ?? unknown],
    [gt`Installed via`, source],
    [gt`Running commit`, `${commit} · ${bundle}`],
    [
      gt`Last update check`,
      checked === null
        ? gt`Not checked yet`
        : check?.failed
          ? gt`Failed · ${{ checked }}`
          : checked,
    ],
  ] as const;
  return (
    <SettingsSection title={gt`Updates`} separated>
      {rows.map(([label, value]) => (
        <View
          key={label}
          className="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1 p-4"
        >
          <Text className="text-base text-foreground">{label}</Text>
          <Text selectable className="text-base tabular-nums text-foreground-muted">
            {value}
          </Text>
        </View>
      ))}
      {check?.update ? (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Open TestFlight`}
          value={check.update.build}
          onPress={openTestFlight}
        />
      ) : null}
    </SettingsSection>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const storeUpdate = useAtomValue(storeUpdateAtom);
  const updateInFlight = useRef(false);
  const hiddenUpdateTapCount = useRef(0);

  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = isIosFork ? null : Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const updateCheckAvailable = isAppUpdateCheckAvailable();
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  async function checkForUpdate() {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    // Failures arrive through onFailure; the settled result only matters for unlocking.
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => Dialog.alert(gt`Update failed`, message),
        onStateChange: (state) =>
          setCheckState({
            state,
            settledUntil: state === "current" ? Date.now() + 3000 : null,
          }),
      }),
    );
    updateInFlight.current = false;
  }

  function handleVersionPress() {
    if (!updateCheckAvailable || updateInFlight.current) return;
    const tap = registerHiddenUpdateTap(hiddenUpdateTapCount.current);
    hiddenUpdateTapCount.current = tap.nextCount;
    if (tap.shouldCheck) {
      void checkForUpdate();
    }
  }

  const statusLabel =
    updateState === "checking"
      ? gt`Checking…`
      : updateState === "downloading"
        ? gt`Downloading…`
        : updateState === "ready"
          ? gt`Update ready`
          : updateState === "restarting"
            ? gt`Restarting…`
            : updateState === "current" && storeUpdate === null && !isIosFork
              ? gt`Up to date`
              : null;

  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">
        <T>Version</T>
      </Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
        {statusLabel ? (
          <Text className="text-xs text-foreground-muted/70">{statusLabel}</Text>
        ) : null}
      </View>
    </View>
  );

  return (
    <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
      {storeUpdate === null ? null : (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Update available`}
          onPress={openStorePage}
        />
      )}
      {!isIosFork ? (
        <SettingsRow
          icon="star"
          label={gt`Rate T3 Code`}
          onPress={() => void tryOpenExternalUrl(storeReviewUrl(storePlatform))}
        />
      ) : null}
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt`Open source licenses`}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsRow icon="doc.text" label={gt`Legal`} fullScreenTarget="SettingsLegal" />
      {updateCheckAvailable ? (
        <Pressable
          accessibilityLabel={gt`Version ${{ version: versionLabel }}`}
          accessibilityRole="text"
          disabled={busy}
          onPress={handleVersionPress}
        >
          {versionRow}
        </Pressable>
      ) : (
        versionRow
      )}
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
