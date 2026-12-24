import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { locationContextRecord } from "@t3tools/shared/locationContext";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";
import { uuidv4 } from "../lib/uuid";
import { startComposerDraftOperation } from "./composerDraftOperations";
import { requestDeviceLocation } from "./request-device-location";
import { captureComposerDraftInsertion, insertComposerDraftContext } from "./use-composer-drafts";

export async function insertDraftLocation(draftKey: string): Promise<void> {
  const insertion = captureComposerDraftInsertion(draftKey);
  const operation = startComposerDraftOperation(draftKey);
  try {
    const location = await requestDeviceLocation();
    if (!location || operation.signal.aborted) return;
    const record = locationContextRecord({
      location,
      label: location.placeName ?? m(msg("Current location")),
      id: uuidv4(),
    });
    insertComposerDraftContext(
      draftKey,
      {
        text: formatComposerContextReference(record),
        context: { version: 1, records: [record] },
      },
      insertion,
    );
  } finally {
    operation.finish();
  }
}
