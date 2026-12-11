import Foundation

func check(_ passed: Bool, _ message: String) {
  if !passed {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
  }
}

func chunk(_ chunker: inout PcmChunker, _ samples: [Int16]) -> [[Int16]] {
  samples.withUnsafeBufferPointer { chunker.append($0) }.map { Array($0) }
}

// The wire format: 16-bit little-endian PCM in base64, both ways.
let samples: [Int16] = [0, 1, -1, 1_234, Int16.max, Int16.min]
let wire = CeoVoicePcm.base64(samples[...])
check(Data(base64Encoded: wire) == Data([0, 0, 1, 0, 255, 255, 210, 4, 255, 127, 0, 128]), "base64 is little-endian 16-bit")
guard let floats = CeoVoicePcm.floats(fromBase64: wire) else {
  check(false, "valid speech decodes")
  exit(1)
}
check(floats.map { Int16(($0 * 32_768).rounded()) } == samples, "speech decodes to the samples sent")
check(floats.allSatisfy { (-1...1).contains($0) }, "decoded samples stay in -1...1")
check(CeoVoicePcm.floats(fromBase64: Data([1, 2, 3]).base64EncodedString()) == nil, "half a sample is refused")
check(CeoVoicePcm.floats(fromBase64: "not base64!") == nil, "text that is not base64 is refused")
check(CeoVoicePcm.floats(fromBase64: "") == nil, "an empty chunk is refused")

// The level matches the server's speech detector: RMS on the 16-bit scale.
check(CeoVoicePcm.level([Int16](repeating: 1_000, count: 960)[...]) == 1_000, "a steady signal's level is its value")
check(CeoVoicePcm.level([500, -500, 500, -500][...]) == 500, "the level is the root mean square")
check(CeoVoicePcm.level([Int16]()[...]) == 0, "an empty chunk is silent")

// The microphone goes out in whole 40 ms chunks, in order, whatever size the hardware hands over.
var chunker = PcmChunker()
check(CeoVoicePcm.chunkFrames == 960, "a chunk is 40 ms at 24 kHz")
let stream = (0..<5_000).map { Int16(truncatingIfNeeded: $0) }
check(chunk(&chunker, Array(stream[0..<500])).isEmpty, "less than a chunk waits")
let first = chunk(&chunker, Array(stream[500..<1_000]))
check(first.count == 1 && first[0] == Array(stream[0..<960]), "a whole chunk goes out once there is one")
let next = chunk(&chunker, Array(stream[1_000..<3_000]))
check(next.count == 2 && next.joined().elementsEqual(stream[960..<2_880]), "the remainder leads the next chunks")
chunker.reset()
check(chunk(&chunker, Array(stream[3_000..<3_959])).isEmpty, "reset drops the remainder")
check(chunk(&chunker, [7]) == [Array(stream[3_000..<3_959]) + [7]], "a reset chunker starts clean")

// The working sound: one quiet 40 ms blip per 0.9 s, no click at either end, never words.
let period = WorkingCue.period(sampleRate: 24_000)
check(period.count == 21_600, "the cue repeats every 0.9 s")
check(period[960...].allSatisfy { $0 == 0 }, "only the first 40 ms of each period sounds")
check(period.allSatisfy { abs($0) <= WorkingCue.peak }, "the blip stays quiet")
check(abs(period[0]) < 0.001 && abs(period[959]) < 0.001, "the blip fades in and out")
check(period[0..<960].contains { abs($0) > 0.05 }, "the blip is audible")

// Mic chunks that could hold a blip or its echo (blip 40 ms, echo up to 200 ms after it).
func heard(_ start: Double, _ end: Double) -> Bool {
  WorkingCue.heard(chunkStart: 100 + start, end: 100 + end, cueStart: 100)
}
check(!heard(-0.04, 0), "a chunk before the cue started heard nothing")
check(heard(-0.02, 0.02), "a chunk across the cue's start heard the first blip")
check(heard(0.20, 0.24), "a chunk in the echo heard the blip")
check(!heard(0.30, 0.34), "a chunk between blips heard nothing")
check(!heard(0.80, 0.84), "a chunk just before the next blip heard nothing")
check(heard(0.88, 0.92), "a chunk across the next blip heard it")
check(heard(9.02, 9.06), "blips keep coming every 0.9 s")
check(!heard(9.25, 9.29), "and stay quiet between")

print("ceo-voice tests passed")
