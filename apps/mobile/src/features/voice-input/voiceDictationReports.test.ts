import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceDictationReport } from "@t3tools/contracts/speech";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDictationReportQueue,
  MAX_QUEUED_REPORTS,
  MAX_REPORT_AGE_MS,
} from "./voiceDictationReports";

const MAC = EnvironmentId.make("office-mac");
const NOW = Date.UTC(2026, 11, 11, 14, 55, 13);

const report = (totalMs: number): VoiceDictationReport => ({
  outcome: "failed",
  phase: "transcribing",
  reason: "Could not reach Office Mac to transcribe this recording.",
  recordedMs: 108_614,
  totalMs,
  recordingKept: true,
});

/** One device's saved file, shared by every queue opened on it, as across app restarts. */
function device() {
  let saved: string | null = null;
  let now = NOW;
  let connected = false;
  const sent: VoiceDictationReport[] = [];
  const send = vi.fn(async (_connection: string, value: VoiceDictationReport) => {
    sent.push(value);
  });
  const open = () =>
    createDictationReportQueue<string>({
      read: () => saved,
      write: (contents) => {
        saved = contents;
      },
      connection: ({ environmentId }) => (connected ? `connection to ${environmentId}` : null),
      send,
      now: () => now,
    });
  return {
    open,
    send,
    sent,
    connect: () => {
      connected = true;
    },
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

describe("dictation reports", () => {
  it("wait on the device while the environment is unreachable and go out, in order, after a restart", async () => {
    const phone = device();
    const before = phone.open();
    await before.add({ environmentId: MAC, cloud: false }, report(148_298));
    await before.add({ environmentId: MAC, cloud: false }, report(20_000));
    expect(phone.send).not.toHaveBeenCalled();

    phone.connect();
    const after = phone.open();
    await after.flush();
    expect(phone.sent).toEqual([
      { ...report(148_298), endedAt: "2026-12-11T14:55:13.000Z" },
      { ...report(20_000), endedAt: "2026-12-11T14:55:13.000Z" },
    ]);
    expect(phone.open().pending()).toEqual([]);
  });

  it("keep a report a dropped connection refused, and drop one the server can never take", async () => {
    const phone = device();
    phone.connect();
    // The errors the environment request reports, by tag, as runSpeech rejects with them.
    phone.send
      .mockRejectedValueOnce({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "Failed to fetch remote environment endpoint (TypeError: Network request failed).",
      })
      .mockRejectedValueOnce({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError", status: 404 });
    const queue = phone.open();
    await queue.add({ environmentId: MAC, cloud: false }, report(1));
    expect(queue.pending()).toHaveLength(1);
    // An older server without the reports endpoint answers 404; sending again cannot help.
    await queue.flush();
    expect(queue.pending()).toEqual([]);
    expect(phone.sent).toEqual([]);
  });

  it("keep only the newest reports from the last week", async () => {
    const phone = device();
    const queue = phone.open();
    for (let index = 0; index < MAX_QUEUED_REPORTS + 5; index++) {
      await queue.add({ environmentId: MAC, cloud: false }, report(index));
    }
    expect(queue.pending().map((pending) => pending.totalMs)).toEqual(
      Array.from({ length: MAX_QUEUED_REPORTS }, (_, index) => index + 5),
    );
    phone.advance(MAX_REPORT_AGE_MS + 1);
    await queue.add({ environmentId: MAC, cloud: false }, report(999));
    expect(
      phone
        .open()
        .pending()
        .map((pending) => pending.totalMs),
    ).toEqual([999]);
  });
});
