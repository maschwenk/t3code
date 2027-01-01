import {
  DEFAULT_CEO_READ_AHEAD_DEPTH,
  DEFAULT_CEO_VOICE,
  DEFAULT_CEO_VOICE_DAILY_CAP_USD,
} from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { defaultCeoBriefModelSelection } from "@t3tools/shared/serverSettings";
import { T, useGT } from "gt-react";

import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { toastManager } from "../ui/toast";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { SecretInput } from "./SecretInput";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

/** Shows only when every machine in scope serves CTO mode; older servers drop its settings. */
export function CeoModeRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.ceoMode !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("ceo-mode")}
      settingKeys={["ceoModeEnabled"]}
      description={gt`Go through stalled threads one card at a time. Each card says what the thread needs from you and offers a few answers. While this is on, the brief model writes cards in the background, even with CTO mode closed.`}
      control={
        <ScopedSwitch
          settingKeys={["ceoModeEnabled"]}
          checked={settings.ceoModeEnabled}
          onCheckedChange={(checked) => updateSettings({ ceoModeEnabled: Boolean(checked) })}
          aria-label={gt`CTO mode`}
        />
      }
    >
      {settings.ceoModeEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <CeoBriefModelRow />
          <CeoReadAheadRow />
          <CeoBriefNotesRow />
          <CeoVoiceEndpointRow />
          <CeoVoiceApiKeyRow />
          <CeoVoiceNameRow />
          <CeoVoiceDailyCapRow />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function CeoBriefModelRow() {
  const searchableSetting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const briefSelection = settings.ceoBriefModelSelection ?? defaultCeoBriefModelSelection(settings);
  const targets = useTextGenerationTargets({
    environmentId: environment?.environmentId ?? null,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [briefSelection],
  });
  const instanceEntries = targets.entries;
  const selection = resolveAppModelSelectionState(
    { ...settings, textGenerationModelSelection: briefSelection },
    targets.providers,
    instanceEntries,
  );
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    targets.providers,
    selection.instanceId,
    selection.model,
  );
  const instanceEntry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);
  const modelDisabledReason = useScopedModelDisabledReason(
    "ceoBriefModelSelection",
    settings,
    instanceEntries,
  );
  const setModel = (next: ReturnType<typeof createModelSelection>) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({ type: "error", title: gt`Brief model not saved`, description: reason });
      return;
    }
    updateSettings({ ceoBriefModelSelection: next });
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["ceoBriefModelSelection"]}
      {...searchableSetting("ceo-brief-model")}
      description={gt`The model and effort that read a stalled thread and write its card. Higher effort writes better briefs but takes longer. Each brief is kept until its thread changes.`}
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">
            <T>Connect an environment first.</T>
          </span>
        ) : instanceEntry === undefined ? (
          <span className="text-sm text-muted-foreground">
            <T>No text generation providers available.</T>
          </span>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            <ProviderModelPicker
              environmentId={environment?.environmentId ?? null}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={instanceEntries}
              modelOptionsByInstance={modelOptionsByInstance}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              settingLabel={gt`CTO mode brief model`}
              getModelDisabledReason={modelDisabledReason}
              onInstanceModelChange={(instanceId, model) =>
                setModel(pickModelSelection(selection, instanceId, model, instanceEntries))
              }
            />
            <TraitsPicker
              provider={instanceEntry.driverKind}
              models={instanceEntry.models}
              model={selection.model}
              modelOptions={selection.options ?? []}
              allowPromptInjectedEffort={false}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onModelOptionsChange={(options) =>
                setModel(createModelSelection(selection.instanceId, selection.model, options))
              }
            />
          </div>
        )
      }
    />
  );
}

function CeoReadAheadRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["ceoReadAheadDepth"]);
  const gt = useGT();
  const depth = settings.ceoReadAheadDepth;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("ceo-read-ahead")}
      settingKeys={["ceoReadAheadDepth"]}
      description={gt`How many cards at the front of the line keep a written brief, so they are ready when you open CTO mode.`}
      resetAction={
        mixed || depth !== DEFAULT_CEO_READ_AHEAD_DEPTH ? (
          <SettingResetButton
            ariaLabel={gt`Reset read-ahead to default`}
            onClick={() => updateSettings({ ceoReadAheadDepth: DEFAULT_CEO_READ_AHEAD_DEPTH })}
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : depth}
            min={1}
            max={20}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === depth)) return;
              updateSettings({ ceoReadAheadDepth: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Cards read ahead`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

function CeoBriefNotesRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("ceo-brief-notes")}
      settingKeys={["ceoBriefNotesPath"]}
      description={gt`A text file on this machine that every brief writer reads before the thread, for context only you have, such as where repositories moved. Leave it empty for none.`}
      control={
        <DraftInput
          size="sm"
          className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
          aria-label={gt`Brief writer notes file`}
          placeholder="~/ceo-brief-notes.md"
          spellCheck={false}
          autoComplete="off"
          value={settings.ceoBriefNotesPath}
          onCommit={(next) => {
            const notesPath = next.trim();
            if (notesPath !== settings.ceoBriefNotesPath) {
              updateSettings({ ceoBriefNotesPath: notesPath });
            }
          }}
        />
      }
    />
  );
}

function CeoVoiceEndpointRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("ceo-voice-endpoint")}
      settingKeys={["ceoVoice"]}
      description={gt`Base URL of the realtime voice endpoint CTO mode talks through. Leave it empty to keep voice off.`}
      control={
        <DraftInput
          size="sm"
          className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
          aria-label={gt`Realtime voice endpoint`}
          placeholder="https://"
          inputMode="url"
          spellCheck={false}
          autoComplete="off"
          value={settings.ceoVoice.endpointUrl}
          onCommit={(next) => {
            const endpointUrl = next.trim();
            if (endpointUrl !== settings.ceoVoice.endpointUrl) {
              updateSettings({ ceoVoice: { endpointUrl } });
            }
          }}
        />
      }
    />
  );
}

function CeoVoiceApiKeyRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  // The server sends a stored key back redacted, or as a secret reference.
  const configured = settings.ceoVoice.apiKey !== "";
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("ceo-voice-api-key")}
      settingKeys={["ceoVoice"]}
      description={gt`Sent only to the realtime voice endpoint above. Changing the endpoint clears a saved key.`}
      control={
        <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
          <SecretInput
            size="sm"
            className="min-w-0 flex-1"
            aria-label={gt`Realtime voice API key`}
            configured={configured}
            value=""
            onCommit={(next) => {
              const apiKey = next.trim();
              if (apiKey !== "") updateSettings({ ceoVoice: { apiKey } });
            }}
          />
          {configured ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => updateSettings({ ceoVoice: { apiKey: "" } })}
            >
              <T>Remove</T>
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

function CeoVoiceNameRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const voice = settings.ceoVoice.voice;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("ceo-voice-name")}
      settingKeys={["ceoVoice"]}
      description={gt`The voice CTO mode speaks in, as the realtime voice endpoint names it.`}
      resetAction={
        voice !== DEFAULT_CEO_VOICE ? (
          <SettingResetButton
            ariaLabel={gt`Reset voice to default`}
            onClick={() => updateSettings({ ceoVoice: { voice: DEFAULT_CEO_VOICE } })}
          />
        ) : null
      }
      control={
        <DraftInput
          size="sm"
          className="w-full min-w-0 @min-[32rem]/settings-row:w-56"
          aria-label={gt`Realtime voice`}
          placeholder={DEFAULT_CEO_VOICE}
          spellCheck={false}
          autoComplete="off"
          value={voice}
          onCommit={(next) => {
            const name = next.trim() || DEFAULT_CEO_VOICE;
            if (name !== voice) updateSettings({ ceoVoice: { voice: name } });
          }}
        />
      }
    />
  );
}

function CeoVoiceDailyCapRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const cap = settings.ceoVoice.dailyCapUsd;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("ceo-voice-daily-cap")}
      settingKeys={["ceoVoice"]}
      description={gt`Daily dollar limit for voice. Once it is reached, CTO mode answers in text for the rest of the day.`}
      resetAction={
        cap !== DEFAULT_CEO_VOICE_DAILY_CAP_USD ? (
          <SettingResetButton
            ariaLabel={gt`Reset voice daily cap to default`}
            onClick={() =>
              updateSettings({ ceoVoice: { dailyCapUsd: DEFAULT_CEO_VOICE_DAILY_CAP_USD } })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={cap}
            min={0}
            max={1000}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || value === cap) return;
              updateSettings({ ceoVoice: { dailyCapUsd: value } });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Voice daily cap in dollars`}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}
