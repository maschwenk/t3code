import { chooseRecordingMicrophone } from "../../../speech/browserMicrophones";
import { bytesToBase64, CEO_VOICE_CHUNK_MS, type CeoVoicePcmChunk } from "./ceoVoicePcm";
import workletUrl from "./ceoVoiceMicWorklet.ts?worker&url";

/** Why the mic is not on: the user or the OS said no, there is no mic, or it broke. */
export type CeoMicProblem = "denied" | "no_device" | "failed";

export interface CeoMicChunk {
  readonly pcm: string;
  readonly durationMs: number;
  readonly level: number;
}

export interface CeoVoiceMic {
  /** Starts the mic's audio from a key press or click, if the browser held it back. */
  readonly unlock: () => void;
  readonly stop: () => void;
}

export type CeoMicOpened =
  | { readonly kind: "opened"; readonly mic: CeoVoiceMic }
  | { readonly kind: "failed"; readonly problem: CeoMicProblem }
  | { readonly kind: "aborted" };

const ABORTED: CeoMicOpened = { kind: "aborted" };

interface Stream {
  readonly stream: MediaStream;
  /** The device it records from: empty when the system default stands in for a missing mic. */
  readonly deviceId: string;
}

type Attached =
  | ({ readonly ok: true } & Stream)
  | { readonly ok: false; readonly problem: CeoMicProblem };

// Echo cancellation keeps the voice's own speech, played from the speakers, from reading as the
// user talking over it (which would cut the voice off).
const PROCESSING = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

function problemOf(error: unknown): CeoMicProblem {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no_device";
  return "failed";
}

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach((track) => track.stop());

async function openStream(deviceId: string): Promise<Attached> {
  if (navigator.mediaDevices?.getUserMedia === undefined)
    return { ok: false, problem: "no_device" };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId === "" ? PROCESSING : { ...PROCESSING, deviceId: { exact: deviceId } },
    });
    return { ok: true, stream, deviceId };
  } catch (error) {
    const problem = problemOf(error);
    // The saved mic is gone: the system default is the next best thing.
    if (deviceId !== "" && problem === "no_device") return openStream("");
    return { ok: false, problem };
  }
}

/**
 * Opens the mic for CEO mode's voice and calls `onChunk` with 40 ms of 24 kHz PCM16 as it is
 * captured. Follows the mic the dictation settings pick, moves to another when that one is
 * unplugged or the choice changes, and reports `onLost` when no mic is left. Aborting `signal`
 * stops it, whether it is still opening or open.
 */
export async function openCeoVoiceMic(options: {
  readonly onChunk: (chunk: CeoMicChunk) => void;
  readonly onLost: (problem: CeoMicProblem) => void;
  readonly signal: AbortSignal;
}): Promise<CeoMicOpened> {
  const { signal } = options;
  if (signal.aborted) return ABORTED;
  const first = await openStream(await chooseRecordingMicrophone());
  if (!first.ok) return signal.aborted ? ABORTED : { kind: "failed", problem: first.problem };
  if (signal.aborted) {
    stopTracks(first.stream);
    return ABORTED;
  }

  // Made once the mic is granted: an unanswered prompt holds no audio device. A fixed rate the
  // browser resamples into: a headset mic can run at 16 kHz, under the 24 kHz sent.
  const context = new AudioContext({ sampleRate: 48_000 });
  const graph: {
    stopped: boolean;
    deviceId: string;
    stream: MediaStream | null;
    source: MediaStreamAudioSourceNode | null;
    node: AudioWorkletNode | null;
  } = { stopped: false, deviceId: "", stream: null, source: null, node: null };

  const release = () => {
    graph.source?.disconnect();
    graph.source = null;
    if (graph.stream !== null) stopTracks(graph.stream);
    graph.stream = null;
  };

  const stop = () => {
    if (graph.stopped) return;
    graph.stopped = true;
    signal.removeEventListener("abort", stop);
    navigator.mediaDevices?.removeEventListener("devicechange", onDeviceChange);
    release();
    if (graph.node !== null) {
      graph.node.onprocessorerror = null;
      graph.node.port.onmessage = null;
      graph.node.disconnect();
      graph.node.port.close();
    }
    void context.close().catch(() => {});
  };

  const lose = (problem: CeoMicProblem) => {
    if (graph.stopped) return;
    stop();
    options.onLost(problem);
  };

  const attach = (opened: Stream) => {
    release();
    graph.stream = opened.stream;
    graph.deviceId = opened.deviceId;
    for (const track of opened.stream.getAudioTracks()) {
      track.addEventListener("ended", () => void follow(), { once: true });
    }
    graph.source = context.createMediaStreamSource(opened.stream);
    if (graph.node !== null) graph.source.connect(graph.node);
  };

  // Another mic was plugged in or picked, or this one went away. An unplug fires both the track's
  // end and a device change: one pass at a time, and a change during a pass runs one more.
  let following = false;
  let followAgain = false;
  const follow = async () => {
    if (graph.stopped) return;
    if (following) {
      followAgain = true;
      return;
    }
    following = true;
    try {
      do {
        followAgain = false;
        const wanted = await chooseRecordingMicrophone();
        if (graph.stopped) return;
        const live = graph.stream?.getAudioTracks().some((track) => track.readyState === "live");
        if (live === true && wanted === graph.deviceId) continue;
        const opened = await openStream(wanted);
        if (graph.stopped) {
          if (opened.ok) stopTracks(opened.stream);
          return;
        }
        if (opened.ok) attach(opened);
        else if (!followAgain) lose(opened.problem);
      } while (followAgain && !graph.stopped);
    } finally {
      following = false;
    }
  };
  const onDeviceChange = () => void follow();

  signal.addEventListener("abort", stop, { once: true });
  attach(first);
  try {
    await context.audioWorklet.addModule(workletUrl);
  } catch {
    if (signal.aborted) return ABORTED;
    stop();
    return { kind: "failed", problem: "failed" };
  }
  if (graph.stopped) return signal.aborted ? ABORTED : { kind: "failed", problem: "failed" };
  const node = new AudioWorkletNode(context, "t3-ceo-voice-mic", { channelCount: 1 });
  node.port.onmessage = ({ data }: MessageEvent<CeoVoicePcmChunk>) => {
    if (graph.stopped) return;
    options.onChunk({
      pcm: bytesToBase64(new Uint8Array(data.pcm.buffer)),
      durationMs: CEO_VOICE_CHUNK_MS,
      level: data.level,
    });
  };
  node.onprocessorerror = () => lose("failed");
  graph.node = node;
  graph.source?.connect(node);
  // The processor outputs silence; the connection keeps the graph pulling audio through it.
  node.connect(context.destination);
  // Not awaited: a browser holding audio back until a gesture would hold this open call forever.
  void context.resume().catch(() => {});
  navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
  return {
    kind: "opened",
    mic: {
      unlock: () => {
        if (context.state !== "running" && context.state !== "closed") {
          void context.resume().catch(() => {});
        }
      },
      stop,
    },
  };
}
