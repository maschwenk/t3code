// @effect-diagnostics nodeBuiltinImport:off - test fixture for the recording store, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { VoiceRecordingFiles } from "./voiceRecordings";

/**
 * The recording store's file operations on a real temporary folder, laid out like the app's:
 * a cache folder the system may purge, and the documents folder the store keeps recordings in.
 */
export function createTemporaryRecordingFiles(): VoiceRecordingFiles & {
  readonly cacheFile: (name: string, bytes?: number) => string;
  readonly keptFolder: string;
  readonly path: (uri: string) => string;
  readonly cleanup: () => void;
} {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-voice-recordings-"));
  const cache = NodePath.join(root, "Caches");
  const documents = NodePath.join(root, "Documents");
  const keptFolder = NodePath.join(documents, "voice-recordings");
  const index = NodePath.join(documents, "voice-recordings.json");
  NodeFS.mkdirSync(cache, { recursive: true });
  NodeFS.mkdirSync(documents, { recursive: true });
  const path = (uri: string) => NodeURL.fileURLToPath(uri);
  const uri = (file: string) => NodeURL.pathToFileURL(file).href;
  return {
    keptFolder,
    path,
    cacheFile: (name, bytes = 32_000) => {
      const file = NodePath.join(cache, name);
      NodeFS.writeFileSync(file, Buffer.alloc(bytes, 1));
      return uri(file);
    },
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
  };
}
