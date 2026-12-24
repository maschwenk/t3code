import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { locationContextRecord } from "@t3tools/shared/locationContext";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { serializeComposerMessageForServer } from "./composerContext";
import { withNewThreadLocation } from "./newThreadLocation";
import { buildProjectThreadStartTurnInput } from "./projectThreadStartTurn";

const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);
const measuredAt = Date.parse("2026-12-23T15:00:00Z");
const location = {
  latitude: 33.7489954,
  longitude: -84.3902397,
  accuracyMeters: 11.6,
  nearestAddress: "55 Trinity Ave SW, Atlanta, GA 30303, United States",
  measuredAt,
};
const here = { location, label: "Atlanta, GA", sentAt: measuredAt + 90_000 };

/** What the server receives and what it hands the agent, through the real wire schema. */
function send(text: string) {
  const draft: { messageId: string; text: string; context?: OrchestrationMessageContext } = {
    messageId: "message-1",
    text,
  };
  const message = withNewThreadLocation(draft, here);
  const input = buildProjectThreadStartTurnInput({
    projectId: ProjectId.make("project"),
    projectCwd: "/workspace",
    threadId: "thread",
    commandId: "command",
    messageId: message.messageId,
    createdAt: "2026-12-23T15:01:30Z",
    titleText: message.text,
    ...serializeComposerMessageForServer(message.text, message.context),
    uploadedAttachments: [],
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-6" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceMode: "local",
    branch: null,
    worktreePath: null,
    startFromOrigin: false,
  });
  const context =
    input.message.context && decodeContext(JSON.parse(JSON.stringify(input.message.context)));
  return {
    title: input.titleSeed,
    agentText: projectComposerContextForProvider({
      text: input.message.text,
      records: context?.records ?? [],
    }),
  };
}

describe("a new thread's location", () => {
  it("reaches the agent with its accuracy, address, age and privacy note, but not the title", () => {
    const { title, agentText } = send("Where is the closest pharmacy?");

    expect(title).toBe("Where is the closest pharmacy?");
    expect(agentText).toContain("Where is the closest pharmacy?\n\n[Location: Atlanta, GA;");
    const payload = JSON.parse(agentText.split("\n").find((line) => line.startsWith("{"))!);
    expect(payload).toMatchObject({
      latitude: 33.748995,
      longitude: -84.39024,
      accuracyMeters: 12,
      nearestAddress: location.nearestAddress,
      measuredAt: "2026-12-23T15:00:00.000Z",
      ageWhenSentSeconds: 90,
    });
    expect(payload.note).toContain("never put it in commits, pull requests");
  });

  it("leaves a slash command as typed, since text after it becomes its arguments", () => {
    expect(send("/compact").agentText).toBe("/compact");
    expect(send("/Users/me/app fails to build").agentText).toContain("[Location: Atlanta, GA;");
  });

  it("keeps the location the user already placed in the message", () => {
    const placed = locationContextRecord({ location, label: "Home", id: "placed" });
    const message = {
      messageId: "message-1",
      text: `Coffee near [Home](t3-context://v1/location/${placed.contextId})`,
      context: { version: 1 as const, records: [placed] },
    };
    expect(withNewThreadLocation(message, here)).toBe(message);
  });

  it("is left out when it would push the message past what the server accepts", () => {
    const long = { messageId: "message-1", text: "a".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS) };
    expect(withNewThreadLocation(long, here)).toBe(long);
    const full = {
      messageId: "message-1",
      text: "Compare these",
      context: {
        version: 1 as const,
        records: Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS }, (_, index) =>
          locationContextRecord({ location, label: "Item", id: `item-${index}` }),
        ),
      },
    };
    expect(withNewThreadLocation(full, here)).toBe(full);
  });
});
