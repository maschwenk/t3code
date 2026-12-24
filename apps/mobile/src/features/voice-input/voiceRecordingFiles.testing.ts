// oxlint-disable effecttsgo/node-builtin-import -- test fixture for the recording store, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { VoiceRecordingFiles } from "./voiceRecordings";

/** The native recorder's WAV: a 44-byte header, then 16 kHz mono 16-bit audio, 32 bytes a millisecond. */
const WAV_HEADER_BYTES = 44;
const WAV_BYTES_PER_MS = 32;

/**
 * The recording store's file operations on a real temporary folder, laid out like the app's:
 * a cache folder the system may purge, the documents folder the store keeps recordings in, and
 * the folder iOS's native recorder writes its WAVs to.
 */
export function createTemporaryRecordingFiles(): VoiceRecordingFiles & {
  readonly cacheFile: (name: string, bytes?: number) => string;
  /** A WAV as the native recorder leaves it, holding `durationMs` of audio. */
  readonly captureFile: (name: string, durationMs?: number) => string;
  /** Appends `durationMs` of audio, as the native recorder does while it records. */
  readonly appendAudio: (uri: string, durationMs: number) => void;
  readonly keptFolder: string;
  readonly captureFolder: string;
  readonly path: (uri: string) => string;
  readonly cleanup: () => void;
} {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-voice-recordings-"));
  const cache = NodePath.join(root, "Caches");
  const documents = NodePath.join(root, "Documents");
  const keptFolder = NodePath.join(documents, "voice-recordings");
  const captureFolder = NodePath.join(root, "Application Support", "voice-recordings");
  const index = NodePath.join(documents, "voice-recordings.json");
  NodeFS.mkdirSync(cache, { recursive: true });
  NodeFS.mkdirSync(documents, { recursive: true });
  NodeFS.mkdirSync(captureFolder, { recursive: true });
  const path = (uri: string) => NodeURL.fileURLToPath(uri);
  const uri = (file: string) => NodeURL.pathToFileURL(file).href;
  return {
    keptFolder,
    captureFolder,
    path,
    cacheFile: (name, bytes = 32_000) => {
      const file = NodePath.join(cache, name);
      NodeFS.writeFileSync(file, Buffer.alloc(bytes, 1));
      return uri(file);
    },
    captureFile: (name, durationMs = 0) => {
      const file = NodePath.join(captureFolder, name);
      NodeFS.writeFileSync(file, Buffer.alloc(WAV_HEADER_BYTES + durationMs * WAV_BYTES_PER_MS, 1));
      return uri(file);
    },
    appendAudio: (recording, durationMs) =>
      NodeFS.appendFileSync(path(recording), Buffer.alloc(durationMs * WAV_BYTES_PER_MS, 1)),
    cleanup: () => NodeFS.rmSync(root, { recursive: true, force: true }),
    readIndex: () => (NodeFS.existsSync(index) ? NodeFS.readFileSync(index, "utf8") : null),
    writeIndex: (contents) => {
      NodeFS.writeFileSync(`${index}.next`, contents);
      NodeFS.renameSync(`${index}.next`, index);
    },
    keep: (recording, id) => {
      const source = path(recording);
      if (!source.startsWith(cache)) return recording;
      NodeFS.mkdirSync(keptFolder, { recursive: true });
      const destination = NodePath.join(keptFolder, `${id}${NodePath.extname(source)}`);
      NodeFS.renameSync(source, destination);
      return uri(destination);
    },
    exists: (recording) => NodeFS.existsSync(path(recording)),
    remove: (recording) => NodeFS.rmSync(path(recording), { force: true }),
    list: () =>
      NodeFS.existsSync(keptFolder)
        ? NodeFS.readdirSync(keptFolder).map((name) => {
            const file = NodePath.join(keptFolder, name);
            return { uri: uri(file), modifiedAt: NodeFS.statSync(file).mtimeMs };
          })
        : [],
    // As the native module's finalize: only the recorder's own files, length from the file's size.
    finalize: async (recording) => {
      const file = path(recording);
      if (NodePath.dirname(file) !== captureFolder) throw new Error("Not a native capture.");
      const bytes = NodeFS.statSync(file).size - WAV_HEADER_BYTES;
      return Math.floor(Math.max(0, bytes) / WAV_BYTES_PER_MS);
    },
  };
}
