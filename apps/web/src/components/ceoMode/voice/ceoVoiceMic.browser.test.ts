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
