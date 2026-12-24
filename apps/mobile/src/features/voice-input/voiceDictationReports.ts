import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { VoiceDictationReport } from "@t3tools/contracts/speech";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Reports wait at most this long, and this many, for their environment to be reachable. */
export const MAX_QUEUED_REPORTS = 50;
export const MAX_REPORT_AGE_MS = 7 * 24 * 60 * 60_000;

const QueuedReport = Schema.Struct({
  environmentId: EnvironmentId,
  cloud: Schema.Boolean,
  report: VoiceDictationReport,
  queuedAt: Schema.Number,
});
type QueuedReport = typeof QueuedReport.Type;

const decodeQueue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)));
const decodeQueued = Schema.decodeUnknownOption(QueuedReport);

/** Errors that sending again cannot fix: a malformed report, or a server without the endpoint. */
function isPermanentFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  switch (error._tag) {
    case "EnvironmentRequestInvalidError":
    case "EnvironmentResourceNotFoundError":
    case "RemoteEnvironmentAuthInvalidJsonError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError": {
      const status = "status" in error && typeof error.status === "number" ? error.status : 0;
      return status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
    }
    default:
      return false;
  }
}

type DictationReportDestination = {
  readonly environmentId: EnvironmentId;
  readonly cloud: boolean;
};

/**
 * Outcome reports for the environment that transcribes, saved on the device until it confirms
 * each one, so a dictation lost to a dead connection still shows up in its voice log.
 */
export function createDictationReportQueue<Connection>(input: {
  readonly read: () => string | null;
  readonly write: (contents: string) => void;
  /** The environment's connection when it can receive reports now, else null. */
  readonly connection: (destination: DictationReportDestination) => Connection | null;
  readonly send: (connection: Connection, report: VoiceDictationReport) => Promise<void>;
  readonly now: () => number;
}) {
  let queue: QueuedReport[] | null = null;
  let flushing: Promise<void> | null = null;
  let flushAgain = false;

  const load = (): QueuedReport[] => {
    if (queue) return queue;
    let raw: string | null = null;
    try {
      raw = input.read();
    } catch {}
    const saved = Option.getOrElse(
      Option.flatMap(Option.fromNullishOr(raw), decodeQueue),
      () => [],
    );
    queue = saved.flatMap((item) => Option.toArray(decodeQueued(item)));
    return queue;
  };

  const save = () => {
    const now = input.now();
    queue = load()
      .filter((queued) => now - queued.queuedAt <= MAX_REPORT_AGE_MS)
      .slice(-MAX_QUEUED_REPORTS);
    try {
      input.write(JSON.stringify(queue));
    } catch {
      // Still queued in memory; the next change writes the file again.
    }
  };

  const sendAll = async () => {
    // Environments that failed this round wait for the next flush; the others keep going.
    const unreachable = new Set<string>();
    for (const queued of load()) {
      if (unreachable.has(queued.environmentId)) continue;
      const connection = input.connection(queued);
      if (connection === null) {
        unreachable.add(queued.environmentId);
        continue;
      }
      try {
        await input.send(connection, queued.report);
      } catch (error) {
        if (!isPermanentFailure(error)) {
          unreachable.add(queued.environmentId);
          continue;
        }
      }
      queue = load().filter((candidate) => candidate !== queued);
      save();
    }
  };

  const flush = (): Promise<void> => {
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    flushing = (async () => {
      try {
        do {
          flushAgain = false;
          await sendAll();
        } while (flushAgain);
      } finally {
        flushing = null;
      }
    })();
    return flushing;
  };

  return {
    add(destination: DictationReportDestination, report: VoiceDictationReport): Promise<void> {
      const now = input.now();
      load().push({
        environmentId: destination.environmentId,
        cloud: destination.cloud,
        report: { ...report, endedAt: new Date(now).toISOString() },
        queuedAt: now,
      });
      save();
      return flush();
    },
    flush,
    pending: (): ReadonlyArray<VoiceDictationReport> => load().map((queued) => queued.report),
  };
}
