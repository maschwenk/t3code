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
  readonly stop: () => void;
}

export type CeoMicOpened =
  | { readonly ok: true; readonly mic: CeoVoiceMic }
  | { readonly ok: false; readonly problem: CeoMicProblem };

type Attached =
  | { readonly ok: true; readonly stream: MediaStream }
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

async function openStream(deviceId: string): Promise<Attached> {
  if (navigator.mediaDevices?.getUserMedia === undefined)
    return { ok: false, problem: "no_device" };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId === "" ? PROCESSING : { ...PROCESSING, deviceId: { exact: deviceId } },
    });
    return { ok: true, stream };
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
 * unplugged or the choice changes, and reports `onLost` when no mic is left.
 */
export async function openCeoVoiceMic(options: {
  readonly onChunk: (chunk: CeoMicChunk) => void;
  readonly onLost: (problem: CeoMicProblem) => void;
}): Promise<CeoMicOpened> {
  // A fixed rate the browser resamples into: a headset mic can run at 16 kHz, under the 24 kHz sent.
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
    graph.stream?.getTracks().forEach((track) => track.stop());
    graph.stream = null;
  };

  const attach = async (deviceId: string): Promise<CeoMicProblem | null> => {
    const opened = await openStream(deviceId);
    if (!opened.ok) return opened.problem;
    if (graph.stopped) {
      opened.stream.getTracks().forEach((track) => track.stop());
      return null;
    }
    release();
    graph.stream = opened.stream;
    graph.deviceId = deviceId;
    for (const track of opened.stream.getAudioTracks()) {
      track.addEventListener("ended", () => void follow(), { once: true });
    }
    graph.source = context.createMediaStreamSource(opened.stream);
    if (graph.node !== null) graph.source.connect(graph.node);
    return null;
  };

  // Another mic was plugged in or picked, or this one went away.
  const follow = async () => {
    if (graph.stopped) return;
    const wanted = await chooseRecordingMicrophone();
    const live = graph.stream?.getAudioTracks().some((track) => track.readyState === "live");
    if (live === true && wanted === graph.deviceId) return;
    const problem = await attach(wanted);
    if (problem === null || graph.stopped) return;
    release();
    options.onLost(problem);
  };
  const onDeviceChange = () => void follow();

  const stop = () => {
    if (graph.stopped) return;
    graph.stopped = true;
    navigator.mediaDevices?.removeEventListener("devicechange", onDeviceChange);
    release();
    graph.node?.disconnect();
    graph.node?.port.close();
    void context.close().catch(() => {});
  };

  const problem = await attach(await chooseRecordingMicrophone());
  if (problem !== null) {
    stop();
    return { ok: false, problem };
  }
  try {
    await context.audioWorklet.addModule(workletUrl);
    if (graph.stopped) return { ok: true, mic: { stop } };
    const node = new AudioWorkletNode(context, "t3-ceo-voice-mic", { channelCount: 1 });
    node.port.onmessage = ({ data }: MessageEvent<CeoVoicePcmChunk>) => {
      if (graph.stopped) return;
      options.onChunk({
        pcm: bytesToBase64(new Uint8Array(data.pcm.buffer)),
        durationMs: CEO_VOICE_CHUNK_MS,
        level: data.level,
      });
    };
    graph.node = node;
    graph.source?.connect(node);
    // The processor outputs silence; the connection keeps the graph pulling audio through it.
    node.connect(context.destination);
    await context.resume();
    navigator.mediaDevices.addEventListener("devicechange", onDeviceChange);
    return { ok: true, mic: { stop } };
  } catch {
    stop();
    return { ok: false, problem: "failed" };
  }
}
