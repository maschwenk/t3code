import { Directory, File, Paths } from "expo-file-system";

import { uuidv4 } from "../../lib/uuid";
import { voiceCapture } from "../../native/voiceCapture";
import { VoiceRecordings, type VoiceRecordingFiles } from "./voiceRecordings";

const folder = () => new Directory(Paths.document, "voice-recordings");
const indexFile = () => new File(Paths.document, "voice-recordings.json");

// iOS can name the same container /var/... or /private/var/....
const comparablePath = (uri: string) =>
  decodeURI(uri)
    .replace(/^file:\/\//, "")
    .replace(/^\/private\//, "/");

const files: VoiceRecordingFiles = {
  readIndex: () => {
    const file = indexFile();
    return file.exists ? file.textSync() : null;
  },
  writeIndex: (contents) => {
    // Replacing the list in one move means an exit mid-write never leaves half a list.
    const next = new File(Paths.document, "voice-recordings.json.next");
    next.writeSync(contents);
    next.moveSync(indexFile(), { overwrite: true });
  },
  keep: (uri, id) => {
    // The system may purge its cache folder; any other capture folder already lasts.
    if (!comparablePath(uri).startsWith(comparablePath(Paths.cache.uri))) return uri;
    const directory = folder();
    directory.create({ idempotent: true, intermediates: true });
    const file = new File(uri);
    file.moveSync(new File(directory, `${id}${file.extension}`), { overwrite: true });
    return file.uri;
  },
  exists: (uri) => new File(uri).exists,
  remove: (uri) => {
    const file = new File(uri);
    if (file.exists) file.delete();
  },
  list: () => {
    const directory = folder();
    if (!directory.exists) return [];
    return directory
      .list()
      .flatMap((entry) =>
        entry instanceof File ? [{ uri: entry.uri, modifiedAt: entry.lastModified }] : [],
      );
  },
  ...(voiceCapture ? { finalize: finalizeNativeCapture(voiceCapture) } : {}),
};

/** iOS's native recorder writes into its own folder, where a recording stays while it is kept. */
function finalizeNativeCapture(capture: NonNullable<typeof voiceCapture>) {
  return async (uri: string) => {
    if (!comparablePath(uri).startsWith(comparablePath(capture.directory))) {
      throw new Error("Not a native capture.");
    }
    return (await capture.finalize(uri)).durationMs;
  };
}

/** The app's recordings, kept until their text lands; see VoiceRecordings for how long. */
export const voiceRecordingStore = new VoiceRecordings(files, {
  now: () => Date.now(),
  newId: uuidv4,
});
