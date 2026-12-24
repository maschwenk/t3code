import { useAtomValue } from "@effect/atom-react";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import { setCloudSpeechKey } from "@t3tools/client-runtime/voice-input";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { CloudSpeechApiKey } from "@t3tools/contracts/speech";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Schema from "effect/Schema";
import Constants from "expo-constants";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { ScrollView, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Sheet } from "../../components/ui/Sheet";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { readAloudConnectionAtom, runSpeech } from "../voice-input/voiceDestination";
import { SettingsSection } from "./components/SettingsSection";

const isApiKey = Schema.is(CloudSpeechApiKey);

/** The environment speaks replies aloud, so its ElevenLabs key picks the voice for every device. */
export function ReadAloudVoiceSection({ environment }: { environment: EnvironmentPresentation }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canManage = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const saved = Boolean(environment.serverConfig?.settings.cloudSpeechCredentials?.elevenlabs);
  return (
    <SettingsSection title={gt`Read aloud on ${{ environment: environment.label }}`}>
      <ListActionRow
        label={gt`${{ provider: "ElevenLabs" }} voice`}
        description={
          saved
            ? gt`On · replies you play are spoken by ${{ provider: "ElevenLabs" }}`
            : canManage
              ? gt`Off · add an API key to replace ${{ voice: "Kokoro" }}`
              : gt`Off · replies are spoken by ${{ voice: "Kokoro" }}`
        }
        disabled={!canManage}
        onPress={() => setOpen(true)}
      />
      {open && (
        <ElevenLabsKeySheet
          environment={environment}
          saved={saved}
          onClose={() => setOpen(false)}
        />
      )}
    </SettingsSection>
  );
}

function ElevenLabsKeySheet({
  environment,
  saved,
  onClose,
}: {
  environment: EnvironmentPresentation;
  saved: boolean;
  onClose: () => void;
}) {
  const gt = useGT();
  const connection = useAtomValue(readAloudConnectionAtom(environment.environmentId));
  const existing = environment.serverConfig?.settings.cloudSpeechCredentials?.elevenlabs;
  const sources =
    Constants.expoConfig?.extra?.secretsFeatureEnabled === true &&
    environment.serverConfig?.secretReferences
      ? configuredSecretSources(environment.serverConfig.settings.secretProviders)
      : [];
  const reference =
    isSecretReference(existing) && sources.some((candidate) => candidate.id === existing.provider)
      ? existing
      : null;
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(reference?.provider ?? null);
  const [draft, setDraft] = useState(reference?.reference ?? "");
  const [saving, setSaving] = useState(false);
  const source = sources.find((candidate) => candidate.id === sourceId);
  const credential =
    sourceId !== null
      ? source && secretRequestReference(source, draft)
      : isApiKey(draft.trim())
        ? draft.trim()
        : undefined;

  const save = async (value: SettingsSecretValue | null) => {
    if (!connection || saving) return;
    setSaving(true);
    try {
      await runSpeech(setCloudSpeechKey(connection, "elevenlabs", value));
    } catch {
      setSaving(false);
      Dialog.alert(
        gt`Could not update the API key`,
        gt`Check the environment connection and your settings permissions.`,
      );
      return;
    }
    onClose();
  };

  return (
    <Sheet
      title={gt`${{ provider: "ElevenLabs" }} voice`}
      onClose={onClose}
      dismissDisabled={saving}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-2 pb-8"
      >
        <Text className="mx-4 text-sm text-foreground-muted">
          <T>
            When you play a reply, <Var>{environment.label}</Var> sends its text to ElevenLabs.
            Anyone who can use <Var>{environment.label}</Var> can bill this key.
          </T>
        </Text>
        {!connection ? (
          <ListActionRow label={gt`Environment not connected`} disabled onPress={() => {}} />
        ) : (
          <>
            {sources.length > 0 && (
              <View className="mx-4 flex-row flex-wrap gap-2">
                <Chip
                  label={gt({ context: "enter the secret value directly" })`Value`}
                  size="small"
                  selected={sourceId === null}
                  disabled={saving}
                  onPress={() => {
                    setDraft("");
                    setSourceId(null);
                  }}
                />
                {sources.map((candidate) => (
                  <Chip
                    key={candidate.id}
                    label={candidate.label}
                    size="small"
                    selected={sourceId === candidate.id}
                    disabled={saving}
                    onPress={() => {
                      setDraft("");
                      setSourceId(candidate.id);
                    }}
                  />
                ))}
              </View>
            )}
            <TextInput
              key={sourceId ?? "literal"}
              accessibilityLabel={
                sourceId
                  ? gt`${{ provider: "ElevenLabs" }} API key reference`
                  : gt`${{ provider: "ElevenLabs" }} API key`
              }
              placeholder={
                source?.referencePlaceholder ??
                (saved ? gt`Saved key · enter a new one to replace` : gt`API key`)
              }
              secureTextEntry={sourceId === null}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              importantForAutofill="no"
              maxLength={4096}
              editable={!saving}
              returnKeyType="done"
              onSubmitEditing={() => {
                if (credential) void save(credential);
              }}
              value={draft}
              onChangeText={setDraft}
              className="mx-4 rounded-lg bg-background px-3 py-2 text-foreground"
            />
            <ListActionRow
              label={saved ? gt`Save key` : gt`Save and use ${{ provider: "ElevenLabs" }}`}
              description={
                draft && !credential
                  ? (source?.invalidReferenceMessage ?? gt`Enter a valid API key.`)
                  : gt`The key needs Text to Speech access.`
              }
              disabled={!credential || saving}
              onPress={() => {
                if (credential) void save(credential);
              }}
            />
            {saved && (
              <ListActionRow
                tone="danger"
                label={gt`Remove key from environment`}
                disabled={saving}
                onPress={() =>
                  Dialog.confirm({
                    title: gt`Remove the ${{ provider: "ElevenLabs" }} key from ${{ environment: environment.label }}?`,
                    message: gt`Replies go back to ${{ voice: "Kokoro" }} on that computer.`,
                    confirmText: gt`Remove key`,
                    destructive: true,
                    onConfirm: () => void save(null),
                  })
                }
              />
            )}
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}
