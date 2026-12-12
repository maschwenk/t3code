import { expect, it, vi } from "vite-plus/test";

import { openCeoVoiceMic } from "./ceoVoiceMic";

/** A real microphone-like stream from a tone, so its tracks really end when stopped. */
function toneStream(): { readonly stream: MediaStream; readonly close: () => Promise<void> } {
  const context = new AudioContext();
  const tone = context.createOscillator();
  const destination = context.createMediaStreamDestination();
  tone.connect(destination);
  tone.start();
  return { stream: destination.stream, close: () => context.close() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("stops a microphone granted after voice turned off, and makes no audio graph before the grant", async () => {
  const permission = deferred<MediaStream>();
  using getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockReturnValue(permission.promise);
  using loadWorklet = vi.spyOn(AudioWorklet.prototype, "addModule");
  const controller = new AbortController();
  const opening = openCeoVoiceMic({ onChunk: vi.fn(), onLost: vi.fn(), signal: controller.signal });
  await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
  // The prompt is still up when the user switches to Text.
  controller.abort();
  const tone = toneStream();
  permission.resolve(tone.stream);
  await expect(opening).resolves.toEqual({ kind: "aborted" });
  expect(tone.stream.getAudioTracks().map((track) => track.readyState)).toEqual(["ended"]);
  expect(loadWorklet).not.toHaveBeenCalled();
  await tone.close();
});

it("asks for no microphone when voice turns off while the mics are still being listed", async () => {
  const listed = deferred<Array<MediaDeviceInfo>>();
  using enumerate = vi
    .spyOn(navigator.mediaDevices, "enumerateDevices")
    .mockReturnValue(listed.promise);
  using getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValue(new DOMException("Not now.", "NotAllowedError"));
  const controller = new AbortController();
  const opening = openCeoVoiceMic({ onChunk: vi.fn(), onLost: vi.fn(), signal: controller.signal });
  await vi.waitFor(() => expect(enumerate).toHaveBeenCalled());
  controller.abort();
  listed.resolve([]);
  await expect(opening).resolves.toEqual({ kind: "aborted" });
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("lets go of the microphone and says it failed when its audio processing cannot start", async () => {
  const tone = toneStream();
  using _getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValue(tone.stream);
  using _loadWorklet = vi.spyOn(AudioWorklet.prototype, "addModule").mockResolvedValue(undefined);
  vi.stubGlobal("AudioWorkletNode", function missingProcessor(): never {
    throw new DOMException("The processor is missing.", "InvalidStateError");
  });
  try {
    const onLost = vi.fn();
    const opened = await openCeoVoiceMic({
      onChunk: vi.fn(),
      onLost,
      signal: new AbortController().signal,
    });
    expect(opened).toEqual({ kind: "failed", problem: "failed" });
    expect(tone.stream.getAudioTracks().map((track) => track.readyState)).toEqual(["ended"]);
    expect(onLost).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    await tone.close();
  }
});

it("reports a mic unplugged while it starts once, as no microphone", async () => {
  const tone = toneStream();
  const worklet = deferred<void>();
  using loadWorklet = vi
    .spyOn(AudioWorklet.prototype, "addModule")
    .mockReturnValue(worklet.promise);
  using _getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValueOnce(tone.stream)
    .mockRejectedValue(new DOMException("No microphone is left.", "NotFoundError"));
  using closeContext = vi.spyOn(AudioContext.prototype, "close");
  const onLost = vi.fn();
  const opening = openCeoVoiceMic({
    onChunk: vi.fn(),
    onLost,
    signal: new AbortController().signal,
  });
  await vi.waitFor(() => expect(loadWorklet).toHaveBeenCalledOnce());
  // Unplugged while the audio processing loads, and no other mic is there to take over.
  const [track] = tone.stream.getAudioTracks();
  track!.stop();
  track!.dispatchEvent(new Event("ended"));
  await vi.waitFor(() => expect(closeContext).toHaveBeenCalled());
  worklet.resolve();
  await expect(opening).resolves.toEqual({ kind: "failed", problem: "no_device" });
  expect(onLost).not.toHaveBeenCalled();
  await tone.close();
});

it("restarts the audio when it moves to another mic while the system held audio back", async () => {
  const first = toneStream();
  const replacement = toneStream();
  using _getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValueOnce(first.stream)
    .mockResolvedValueOnce(replacement.stream);
  const contexts: Array<AudioContext> = [];
  const createSource = AudioContext.prototype.createMediaStreamSource;
  using _captureContext = vi
    .spyOn(AudioContext.prototype, "createMediaStreamSource")
    .mockImplementation(function (this: AudioContext, stream: MediaStream) {
      contexts.push(this);
      return createSource.call(this, stream);
    });
  const controller = new AbortController();
  const opened = await openCeoVoiceMic({
    onChunk: vi.fn(),
    onLost: vi.fn(),
    signal: controller.signal,
  });
  expect(opened.kind).toBe("opened");
  // A headset leaving suspends the audio, then the mic moves to the built-in one.
  await contexts[0]!.suspend();
  using resume = vi.spyOn(AudioContext.prototype, "resume");
  const [track] = first.stream.getAudioTracks();
  track!.stop();
  track!.dispatchEvent(new Event("ended"));
  await vi.waitFor(() => expect(contexts).toHaveLength(2));
  expect(resume).toHaveBeenCalled();
  controller.abort();
  await first.close();
  await replacement.close();
});

it("stops the microphone and closes its audio graph when aborted while it starts", async () => {
  const tone = toneStream();
  using getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValue(tone.stream);
  const worklet = deferred<void>();
  using loadWorklet = vi
    .spyOn(AudioWorklet.prototype, "addModule")
    .mockReturnValue(worklet.promise);
  using closeContext = vi.spyOn(AudioContext.prototype, "close");
  const controller = new AbortController();
  const opening = openCeoVoiceMic({ onChunk: vi.fn(), onLost: vi.fn(), signal: controller.signal });
  await vi.waitFor(() => expect(loadWorklet).toHaveBeenCalledOnce());
  expect(getUserMedia).toHaveBeenCalledOnce();
  controller.abort();
  expect(tone.stream.getAudioTracks().map((track) => track.readyState)).toEqual(["ended"]);
  expect(closeContext).toHaveBeenCalledOnce();
  worklet.resolve();
  await expect(opening).resolves.toEqual({ kind: "aborted" });
  await tone.close();
});

it("reopens one mic at a time when an unplug's two events race, and a failed first try loses nothing", async () => {
  const first = toneStream();
  const replacement = toneStream();
  const calls: Array<{
    readonly grant: (stream: MediaStream) => void;
    readonly refuse: () => void;
  }> = [];
  let inFlight = 0;
  let mostInFlight = 0;
  using getUserMedia = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(
    () =>
      new Promise<MediaStream>((resolve, reject) => {
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        calls.push({
          grant: (stream) => {
            inFlight -= 1;
            resolve(stream);
          },
          refuse: () => {
            inFlight -= 1;
            reject(new DOMException("The device is going away.", "NotReadableError"));
          },
        });
      }),
  );
  const onLost = vi.fn();
  const controller = new AbortController();
  const opening = openCeoVoiceMic({ onChunk: vi.fn(), onLost, signal: controller.signal });
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  calls[0]!.grant(first.stream);
  expect((await opening).kind).toBe("opened");

  // Unplugging ends the track and changes the device list, back to back.
  const [track] = first.stream.getAudioTracks();
  track!.stop();
  track!.dispatchEvent(new Event("ended"));
  navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  // The device is still going away: the first try fails, and the change after it tries again.
  calls[1]!.refuse();
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  calls[2]!.grant(replacement.stream);
  await vi.waitFor(() => expect(inFlight).toBe(0));
  expect(mostInFlight).toBe(1);
  expect(onLost).not.toHaveBeenCalled();
  expect(getUserMedia).toHaveBeenCalledTimes(3);
  controller.abort();
  await vi.waitFor(() =>
    expect(replacement.stream.getAudioTracks().map((live) => live.readyState)).toEqual(["ended"]),
  );
  await first.close();
  await replacement.close();
});
