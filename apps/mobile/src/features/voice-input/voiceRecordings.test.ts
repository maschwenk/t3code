// @effect-diagnostics nodeBuiltinImport:off - sets file times on the temporary folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createTemporaryRecordingFiles } from "./voiceRecordingFiles.testing";
import {
  RECENT_RECORDING_LIMIT,
  RECENT_RECORDING_MS,
  UNRESOLVED_RECORDING_MS,
  VoiceRecordings,
} from "./voiceRecordings";

const HOUR = 60 * 60_000;
const START = Date.UTC(2026, 11, 11, 15);

function setup() {
  const files = createTemporaryRecordingFiles();
  let now = START;
  let ids = 0;
  const open = () =>
    new VoiceRecordings(files, { now: () => now, newId: () => `recording-${++ids}` });
  return {
    files,
    open,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe("VoiceRecordings", () => {
  it("moves a finished recording out of the purgeable cache and keeps it across a restart", async () => {
    const { files, open } = setup();
    cleanup = files.cleanup;
    const store = open();
    expect(store.load()).toEqual([]);
    const captured = files.cacheFile("recording-a.m4a");
    const id = store.begin({ uri: captured, ownerKey: "thread-1", persistent: true });
    const kept = await store.finish(id, { uri: captured, recordedMs: 108_614.4 });
    store.settle(id, { outcome: "failed", message: "Could not reach the Mac." });

    expect(files.path(kept)).toBe(NodePath.join(files.keptFolder, `${id}.m4a`));
    expect(NodeFS.existsSync(files.path(captured))).toBe(false);
    expect(NodeFS.existsSync(files.path(kept))).toBe(true);

    const restarted = open();
    // It ended in an error the person saw, so a restart does not offer it again.
    expect(restarted.load()).toEqual([]);
    expect(restarted.getSnapshot()).toMatchObject([
      {
        id,
        uri: kept,
        ownerKey: "thread-1",
        recordedMs: 108_614,
        status: "failed",
        message: "Could not reach the Mac.",
        resolvedAt: null,
      },
    ]);
  });

  it.each([
    { cutOff: "while recording", finished: false },
    { cutOff: "while transcribing", finished: true },
  ])("hands back a recording an app exit cut off $cutOff", async ({ finished }) => {
    const { files, open } = setup();
    cleanup = files.cleanup;
    const store = open();
    const captured = files.cacheFile("recording-b.m4a");
    const id = store.begin({ uri: captured, ownerKey: "thread-1", persistent: true });
    if (finished) await store.finish(id, { uri: captured, recordedMs: 30_000 });

    const cutOff = open().load();
    expect(cutOff).toMatchObject([{ id, status: "closed", ownerKey: "thread-1" }]);
    expect(files.path(cutOff[0]!.uri)).toBe(NodePath.join(files.keptFolder, `${id}.m4a`));
    expect(NodeFS.existsSync(files.path(cutOff[0]!.uri))).toBe(true);
  });

  it("keeps the last ten recordings for a day and an untranscribed one for a week", async () => {
    const { files, open, advance } = setup();
    cleanup = files.cleanup;
    const store = open();
    const record = async (outcome: "inserted" | "failed") => {
      const captured = files.cacheFile(`recording-${store.getSnapshot().length}.m4a`);
      const id = store.begin({ uri: captured, ownerKey: "thread-1", persistent: true });
      const uri = await store.finish(id, { uri: captured, recordedMs: 1_000 });
      store.settle(id, { outcome });
      advance(60_000);
      return { id, uri };
    };

    const untranscribed = await record("failed");
    const dismissed = await record("failed");
    store.dismiss(dismissed.id);
    const inserted: Array<{ readonly id: string; readonly uri: string }> = [];
    for (let count = 0; count < RECENT_RECORDING_LIMIT; count++) {
      inserted.push(await record("inserted"));
    }
    const ids = store.getSnapshot().map((recording) => recording.id);
    // Ten newer recordings push out the dismissed one; the untranscribed one is still waiting.
    expect(ids).toContain(untranscribed.id);
    expect(ids).not.toContain(dismissed.id);
    expect(NodeFS.existsSync(files.path(dismissed.uri))).toBe(false);
    expect(ids).toHaveLength(RECENT_RECORDING_LIMIT + 1);

    advance(RECENT_RECORDING_MS);
    await record("inserted");
    const afterADay = store.getSnapshot().map((recording) => recording.id);
    expect(afterADay).toContain(untranscribed.id);
    expect(afterADay.filter((id) => inserted.some((recording) => recording.id === id))).toEqual([]);
    expect(inserted.every(({ uri }) => !NodeFS.existsSync(files.path(uri)))).toBe(true);

    advance(UNRESOLVED_RECORDING_MS);
    await record("inserted");
    expect(store.getSnapshot().map((recording) => recording.id)).not.toContain(untranscribed.id);
    expect(NodeFS.existsSync(files.path(untranscribed.uri))).toBe(false);
  });

  it("recovers files its saved list lost and deletes week-old strays", () => {
    const { files, open } = setup();
    cleanup = files.cleanup;
    NodeFS.mkdirSync(files.keptFolder, { recursive: true });
    const recent = NodePath.join(files.keptFolder, "lost.m4a");
    const stale = NodePath.join(files.keptFolder, "stale.m4a");
    NodeFS.writeFileSync(recent, "audio");
    NodeFS.writeFileSync(stale, "audio");
    NodeFS.utimesSync(recent, new Date(START - HOUR), new Date(START - HOUR));
    const weekAgo = new Date(START - UNRESOLVED_RECORDING_MS - HOUR);
    NodeFS.utimesSync(stale, weekAgo, weekAgo);
    files.writeIndex("{ damaged");

    const store = open();
    store.load();
    expect(store.getSnapshot()).toMatchObject([
      { status: "closed", ownerKey: "", startedAt: START - HOUR, resolvedAt: null },
    ]);
    expect(NodeFS.existsSync(recent)).toBe(true);
    expect(NodeFS.existsSync(stale)).toBe(false);
  });

  it("keeps the text of a recording transcribed again and lets it age out", async () => {
    const { files, open } = setup();
    cleanup = files.cleanup;
    const store = open();
    const captured = files.cacheFile("recording-c.m4a");
    const id = store.begin({ uri: captured, ownerKey: "thread-1", persistent: true });
    await store.finish(id, { uri: captured, recordedMs: 5_000 });
    store.settle(id, { outcome: "empty" });
    store.transcribed(id, "found it after all");
    expect(store.get(id)).toMatchObject({
      status: "transcribed",
      text: "found it after all",
      resolvedAt: START,
    });
    store.remove(id);
    expect(store.getSnapshot()).toEqual([]);
    expect(NodeFS.readdirSync(files.keptFolder)).toEqual([]);
  });
});
