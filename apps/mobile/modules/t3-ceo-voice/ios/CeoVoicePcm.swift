import Foundation

/// CEO mode voice's wire audio: 16-bit little-endian mono PCM at 24 kHz, base64 encoded.
enum CeoVoicePcm {
  static let sampleRate = 24_000
  /// 40 ms, the middle of the protocol's 20 to 40 ms range for mic chunks.
  static let chunkFrames = 960

  /// Samples in -1...1, or nil when the text is not base64 or holds half a sample.
  static func floats(fromBase64 base64: String) -> [Float]? {
    guard let data = Data(base64Encoded: base64), data.count.isMultiple(of: 2), !data.isEmpty else {
      return nil
    }
    return data.withUnsafeBytes { raw -> [Float] in
      let count = raw.count / 2
      var samples = [Float](repeating: 0, count: count)
      for index in 0..<count {
        let low = UInt16(raw[index * 2])
        let high = UInt16(raw[index * 2 + 1])
        samples[index] = Float(Int16(bitPattern: low | (high << 8))) / 32_768
      }
      return samples
    }
  }

  static func base64(_ samples: ArraySlice<Int16>) -> String {
    var data = Data(capacity: samples.count * 2)
    for sample in samples {
      let bits = UInt16(bitPattern: sample)
      data.append(UInt8(truncatingIfNeeded: bits))
      data.append(UInt8(truncatingIfNeeded: bits >> 8))
    }
    return data.base64EncodedString()
  }

  /// Root mean square on the 16-bit scale: about 30 in a quiet room, thousands in speech.
  static func level(_ samples: ArraySlice<Int16>) -> Double {
    guard !samples.isEmpty else { return 0 }
    var sum = 0.0
    for sample in samples {
      let value = Double(sample)
      sum += value * value
    }
    return (sum / Double(samples.count)).squareRoot()
  }
}

/// Cuts a stream of samples into whole chunks, keeping the remainder for the next append.
struct PcmChunker {
  let chunkFrames: Int
  private var pending: [Int16] = []

  init(chunkFrames: Int = CeoVoicePcm.chunkFrames) {
    self.chunkFrames = chunkFrames
  }

  mutating func append(_ samples: UnsafeBufferPointer<Int16>) -> [ArraySlice<Int16>] {
    pending.append(contentsOf: samples)
    var chunks: [ArraySlice<Int16>] = []
    var start = 0
    while pending.count - start >= chunkFrames {
      chunks.append(pending[start..<start + chunkFrames])
      start += chunkFrames
    }
    if start > 0 {
      // Copied out before the buffer shifts under the slices.
      chunks = chunks.map { ArraySlice(Array($0)) }
      pending.removeFirst(start)
    }
    return chunks
  }

  mutating func reset() {
    pending.removeAll(keepingCapacity: true)
  }

  /// Samples held for the next chunk.
  var pendingCount: Int { pending.count }

  /// When each of `count` chunks just cut ended, in seconds, given that the samples appended
  /// last end at `bufferEnd` and `pendingCount` of them wait for the next chunk.
  func chunkEnds(count: Int, bufferEnd: Double, sampleRate: Double) -> [Double] {
    let last = bufferEnd - Double(pending.count) / sampleRate
    let chunkSeconds = Double(chunkFrames) / sampleRate
    return (0..<count).map { last - Double(count - 1 - $0) * chunkSeconds }
  }
}

/// The soft "working" sound while Claude works: one short, quiet blip per period, never words.
/// Each blip is 40 ms, under the 60 ms of sound the server needs to take it for the user talking,
/// should any of it leak back into the microphone.
enum WorkingCue {
  static let periodSeconds = 0.9
  static let blipSeconds = 0.04
  static let peak: Float = 0.12
  /// How long after a blip ends its echo may still reach the microphone.
  static let echoSeconds = 0.2

  /// Whether a mic chunk captured from `start` to `end` could hold a blip, or its echo, of a cue
  /// that began looping at `cueStart` and, if `cueStop` is set, stopped then (all in seconds on
  /// one clock). A blip that started before the stop still echoes after it.
  static func heard(
    chunkStart start: Double, end: Double, cueStart: Double, cueStop: Double? = nil
  ) -> Bool {
    guard end > cueStart else { return false }
    let audible = blipSeconds + echoSeconds
    // The first blip still audible when the chunk starts; blips are further apart than `audible`.
    let first = max(0, ((start - audible - cueStart) / periodSeconds).rounded(.down) + 1)
    let blip = cueStart + first * periodSeconds
    if let cueStop, blip >= cueStop { return false }
    return blip < end
  }

  static func period(sampleRate: Double) -> [Float] {
    let total = Int(sampleRate * periodSeconds)
    let blip = Int(sampleRate * blipSeconds)
    var samples = [Float](repeating: 0, count: total)
    for index in 0..<blip {
      let time = Double(index) / sampleRate
      // A raised-cosine envelope: no click at either end.
      let envelope = Float(0.5 - 0.5 * cos(2 * Double.pi * Double(index) / Double(blip - 1)))
      let tone = sin(2 * Double.pi * 660 * time) + 0.35 * sin(2 * Double.pi * 1_320 * time)
      samples[index] = peak * envelope * Float(tone / 1.35)
    }
    return samples
  }
}
