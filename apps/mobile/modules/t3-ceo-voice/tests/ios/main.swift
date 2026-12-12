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

// The cue stopping keeps the last blip's echo marked, and nothing after it.
func heardStopped(_ start: Double, _ end: Double, stop: Double) -> Bool {
  WorkingCue.heard(chunkStart: 100 + start, end: 100 + end, cueStart: 100, cueStop: 100 + stop)
}
check(heardStopped(1.82, 1.86, stop: 1.81), "a blip cut short by the stop still echoes into the next chunk")
check(heardStopped(1.98, 2.02, stop: 1.85), "its echo tail is still marked after the stop")
check(!heardStopped(2.10, 2.14, stop: 1.85), "after the tail the mic is the user again")
check(!heardStopped(2.68, 2.72, stop: 1.85), "a blip that never played is not marked")

// Each chunk cut from one hardware buffer gets its own time, not the buffer's end.
var timed = PcmChunker()
let cut = chunk(&timed, [Int16](repeating: 0, count: 2_500))
let ends = timed.chunkEnds(count: cut.count, bufferEnd: 10, sampleRate: 24_000)
check(cut.count == 2 && timed.pendingCount == 580, "2,500 samples make two chunks and leave 580")
check(abs(ends[1] - (10 - 580.0 / 24_000)) < 1e-9, "the last chunk ends where the leftover starts")
check(abs(ends[1] - ends[0] - 0.04) < 1e-9, "the chunk before it ends 40 ms earlier")

// Route changes in a burst make one rebuild, after the last of them; none is dropped.
var schedule = RebuildSchedule()
schedule.changed(at: 0)
schedule.changed(at: 0.12)
check(!schedule.fire(at: 0.25), "the first change's timer finds a later change and waits")
check(schedule.fire(at: 0.37), "the rebuild runs once the burst settles")
check(!schedule.fire(at: 0.40), "and only once")
schedule.changed(at: 5)
schedule.cancel()
check(!schedule.fire(at: 5.25), "stopping the voice cancels a pending rebuild")
check(ConfigurationChange.decide(engineRunning: false, formatsChanged: false) == .restart, "a stopped engine at the same formats starts again")
check(ConfigurationChange.decide(engineRunning: false, formatsChanged: true) == .rebuild, "a stopped engine at new formats is rebuilt")
check(ConfigurationChange.decide(engineRunning: true, formatsChanged: true) == .rebuild, "a new hardware format is rebuilt")
check(ConfigurationChange.decide(engineRunning: true, formatsChanged: false) == .keep, "an engine that came through running is kept")

// Rebuilds are capped per minute, and a healthy minute restores them.
var budget = RebuildBudget()
check((0..<RebuildBudget.limit).allSatisfy { budget.spend(at: Double($0)) }, "a burst of route changes rebuilds each time")
check(!budget.spend(at: 10), "a route that never settles runs out of rebuilds")
check(budget.spend(at: 65), "after a quiet minute rebuilds are available again")

print("ceo-voice tests passed")
