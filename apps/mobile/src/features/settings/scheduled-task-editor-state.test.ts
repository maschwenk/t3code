import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { createDraft, editDraft, scheduleEndDraftForTask } from "./scheduledTaskDraft";
import {
  readScheduledTaskEditor,
  rebaseScheduledTaskEditor,
  scheduledTaskEditorSessionAtom,
  startScheduledTaskEditor,
  takeScheduledTaskNewLink,
  updateScheduledTaskEditor,
} from "./scheduled-task-editor-state";

afterEach(() => appAtomRegistry.set(scheduledTaskEditorSessionAtom, null));

describe("scheduled task voice draft", () => {
  const editor = {
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: createDraft(null, null),
  };

  it("keeps the prompt outside the screen and retains its original change baseline", () => {
    startScheduledTaskEditor(editor);
    const original = appAtomRegistry.get(scheduledTaskEditorSessionAtom)!;
    const ownerKey = `scheduled-task:${original.id}`;
    updateScheduledTaskEditor(
      (current) =>
        current && {
          ...current,
          draft: { ...current.draft, prompt: "spoken prompt" },
        },
      null,
    );

    expect(readScheduledTaskEditor(ownerKey, null)?.draft.prompt).toBe("spoken prompt");
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.initial).toBe(editor);
  });
});

describe("new scheduled task link", () => {
  const editing = {
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: createDraft(null, null),
  };
  const newTaskLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [{ name: "SettingsScheduledTasks" }, { name: "SettingsScheduledTaskNew" }],
        },
      },
    ],
  };

  it("drops the last edited task so the new-task screen starts from the default", () => {
    startScheduledTaskEditor(editing);
    expect(takeScheduledTaskNewLink(newTaskLink)).toBe(newTaskLink);
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)).toBeNull();
  });
});

describe("a live update of the task being edited", () => {
  const environmentId = EnvironmentId.make("environment");
  const task = {
    id: ScheduledTaskId.make("task"),
    title: "Review issues",
    prompt: "Review open issues",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project"),
    threadId: null,
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "mobile",
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  } satisfies ScheduledTask;
  const ended = { ...task, endsAt: "2026-12-01T12:00:00.000Z", maxRuns: 9 };
  const open = (edit: Partial<ReturnType<typeof editDraft>>) => {
    startScheduledTaskEditor({
      environmentId,
      environmentLabel: "Environment",
      draft: editDraft(task),
    });
    updateScheduledTaskEditor(
      (current) => current && { ...current, draft: { ...current.draft, ...edit } },
      null,
    );
    rebaseScheduledTaskEditor(environmentId, ended);
    return appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft;
  };

  it("takes the new end unless the user changed it", () => {
    expect(open({ title: "Renamed" })).toMatchObject({
      title: "Renamed",
      end: scheduleEndDraftForTask(ended),
    });
    const opened = scheduleEndDraftForTask({});
    expect(open({ end: { ...opened, maxRuns: "3" } })?.end).toEqual({
      ...scheduleEndDraftForTask(ended),
      maxRuns: "3",
    });
    // The saved end still follows, so a save sends the user's end as a change.
    expect(open({ end: { ...opened, mode: "duration", afterHours: "2" } })?.end).toEqual({
      ...opened,
      mode: "duration",
      afterHours: "2",
      savedEndsAt: ended.endsAt,
      maxRuns: "9",
    });
  });
});
