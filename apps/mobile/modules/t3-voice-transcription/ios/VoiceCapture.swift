import AVFoundation
import ExpoModulesCore
import Foundation
import Synchronization
import os

/// Whether any dictation is recording now, for work that must not disturb it (unloading
/// Parakeet when the app moves to the background).
enum VoiceCaptureActivity {
  private static let count = Atomic<Int>(0)
  static var isRecording: Bool { count.load(ordering: .relaxed) > 0 }
  static func began() { _ = count.add(1, ordering: .relaxed) }
  static func ended() { _ = count.subtract(1, ordering: .relaxed) }
}

enum VoiceCaptureFiles {
  /// <Application Support>/voice-recordings, kept out of iCloud backups. Nothing here is deleted
  /// by the recorder: whoever owns a dictation deletes its file.
  static var directory: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("voice-recordings", isDirectory: true)
  }

  static func makeURL() throws -> URL {
    var folder = directory
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? folder.setResourceValues(values)
    let time = ISO8601DateFormatter.string(
      from: Date(), timeZone: .gmt, formatOptions: [.withYear, .withMonth, .withDay, .withTime])
    return folder.appendingPathComponent("\(time)Z-\(UUID().uuidString).wav")
  }

  /// One of ours: a WAV directly inside the recordings folder.
  static func owns(_ url: URL) -> Bool {
    url.isFileURL && url.pathExtension == "wav"
      && url.deletingLastPathComponent().standardizedFileURL.path
        == directory.standardizedFileURL.path
  }
}

/// Dev-only: a WAV file played in real time as the microphone, because simulators have none.
/// Set with the launch argument `-T3VoiceReplayWav /path/to/file.wav`, or by leaving a file at
/// Documents/voice-replay.wav. Never in a production build on a device.
enum VoiceCaptureReplay {
  static let defaultsKey = "T3VoiceReplayWav"

  static var allowed: Bool {
    #if targetEnvironment(simulator)
      return true
    #else
      guard let variant = Bundle.main.object(forInfoDictionaryKey: "T3AppVariant") as? String else {
        return false
      }
      return variant != "production"
    #endif
  }

  static func file() -> URL? {
    guard allowed else { return nil }
    if let path = UserDefaults.standard.string(forKey: defaultsKey), !path.isEmpty {
      let url = path.hasPrefix("file:") ? URL(string: path) : URL(fileURLWithPath: path)
      if let url, FileManager.default.fileExists(atPath: url.path) { return url }
    }
    let dropped = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("voice-replay.wav")
    return FileManager.default.fileExists(atPath: dropped.path) ? dropped : nil
  }
}

/// What the recorder notes as it runs: the system log always, and in builds that allow the
/// replay hook also Library/Caches/voice-capture.log, which a simulator on Linux can't show
/// otherwise. Events and timings only, never words or audio.
enum VoiceLog {
  private static let logger = Logger(subsystem: "com.t3tools.t3code", category: "voice")
  private static let lock = Mutex(())

  static func note(_ message: String) {
    logger.notice("\(message, privacy: .public)")
    guard VoiceCaptureReplay.allowed else { return }
    let url = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("voice-capture.log")
    let line = "\(ISO8601DateFormatter().string(from: Date())) \(message)\n"
    lock.withLock { _ in
      if let size = try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int,
        size > 512_000
      {
        try? FileManager.default.removeItem(at: url)
      }
      if let handle = try? FileHandle(forWritingTo: url) {
        handle.seekToEndOfFile()
        handle.write(Data(line.utf8))
        try? handle.close()
      } else {
        try? Data(line.utf8).write(to: url)
      }
    }
  }
}

/// A value behind a lock, for state that holds AVFoundation and Speech objects.
final class Locked<Value>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value

  init(_ value: Value) { self.value = value }

  func withLock<Result>(_ body: (inout Value) throws -> Result) rethrows -> Result {
    lock.lock()
    defer { lock.unlock() }
    return try body(&value)
  }
}

/// Receives the 16 kHz mono 16-bit samples as they are written (live words).
protocol VoiceCaptureListener: AnyObject {
  func append(_ samples: UnsafeBufferPointer<Int16>)
  func stop()
}

/// Dictation's microphone: records 16 kHz mono 16-bit PCM straight to a WAV on disk with
/// AVAudioEngine, keeps recording when the app goes to the background or the screen locks (the
/// app declares background audio), and feeds the same samples to live words. Its JS face matches
/// the expo-audio recorder the dictation controller already drives.
final class VoiceCaptureRecorder: SharedObject {
  private static let target = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: Double(WavWriter.sampleRate), channels: 1,
    interleaved: true)!

  private let queue = DispatchQueue(label: "t3.voice.capture", qos: .userInitiated)
  private let makeListener: (URL) -> VoiceCaptureListener?

  // Everything below is touched only on `queue`.
  private var writer: WavWriter?
  private var url: URL?
  private var engine: AVAudioEngine?
  private var replay: DispatchSourceTimer?
  private var converter: AVAudioConverter?
  private var listener: VoiceCaptureListener?
  private var observers: [NSObjectProtocol] = []
  private var limitFrames = Int.max
  private var recording = false
  private var power: Float = -160
  private var restarts = 0

  /// Read off the queue by `uri`, which JS reads synchronously.
  private let currentURL = Mutex<URL?>(nil)

  init(makeListener: @escaping (URL) -> VoiceCaptureListener?) {
    self.makeListener = makeListener
    super.init()
  }

  var uri: String? { currentURL.withLock { $0 }?.absoluteString }

  /// Opens a new file for the next recording.
  func prepare() throws {
    try queue.sync {
      guard !recording else { throw CaptureError.alreadyRecording }
      writer?.close()
      let url = try VoiceCaptureFiles.makeURL()
      writer = try WavWriter(url: url)
      self.url = url
      currentURL.withLock { $0 = url }
      power = -160
    }
  }

  /// Starts recording into the prepared file. A failure arrives as a status event.
  func record(seconds: Double) {
    queue.async { [self] in
      guard !recording, writer != nil else {
        emitStatus(finished: true, error: "The microphone is not prepared.")
        return
      }
      limitFrames = max(1, Int(seconds * Double(WavWriter.sampleRate)))
      restarts = 0
      do {
        if let file = VoiceCaptureReplay.file() {
          try startReplay(file)
          VoiceLog.note("capture: replaying \(file.lastPathComponent) as the microphone")
        } else {
          try startMicrophone()
        }
      } catch {
        VoiceLog.note("capture: start failed: \(error)")
        teardown()
        emitStatus(finished: true, error: "Could not start the microphone. \(error.localizedDescription)")
        return
      }
      recording = true
      VoiceCaptureActivity.began()
      listener = url.flatMap(makeListener)
      observeSession()
    }
  }

  func stop() {
    queue.sync {
      guard recording else { return }
      teardown()
      VoiceLog.note("capture: stopped at \(url.map { "\($0.lastPathComponent)" } ?? "?")")
    }
  }

  func status() -> [String: Any] {
    queue.sync {
      [
        "canRecord": writer != nil || recording,
        "isRecording": recording,
        "durationMillis": writer?.durationMs ?? 0,
        "metering": Double(power),
        "mediaServicesDidReset": false,
        "url": url?.absoluteString as Any,
      ]
    }
  }

  override func sharedObjectWillRelease() {
    queue.sync { if recording { teardown() } else { writer?.close() } }
  }

  // MARK: - Sources

  private func startMicrophone() throws {
    let engine = AVAudioEngine()
    self.engine = engine
    try installTapAndStart(engine)
    observers.append(
      NotificationCenter.default.addObserver(
        forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
      ) { [weak self] _ in
        self?.queue.async { self?.restartMicrophone() }
      })
  }

  private func installTapAndStart(_ engine: AVAudioEngine) throws {
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else { throw CaptureError.noMicrophone }
    // nil takes the bus's own format; any other installTap format the hardware doesn't run at
    // raises an Objective-C exception Swift can't catch.
    input.installTap(onBus: 0, bufferSize: 4_096, format: nil) { [weak self] buffer, _ in
      guard let self, let copy = buffer.copied() else { return }
      self.queue.async { self.process(copy) }
    }
    engine.prepare()
    do {
      try engine.start()
    } catch {
      input.removeTap(onBus: 0)
      throw error
    }
  }

  /// A route change (AirPods in or out, a car) stops the engine; the same file goes on.
  private func restartMicrophone() {
    guard recording, let engine else { return }
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
    restarts += 1
    do {
      guard restarts <= 20 else { throw CaptureError.noMicrophone }
      try installTapAndStart(engine)
      VoiceLog.note("capture: microphone restarted after a route change")
    } catch {
      VoiceLog.note("capture: microphone lost after a route change: \(error)")
      finishByItself()
    }
  }

  private func startReplay(_ file: URL) throws {
    let audio = try AVAudioFile(forReading: file)
    let format = audio.processingFormat
    let chunk = AVAudioFrameCount(format.sampleRate / 10)
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(100), leeway: .milliseconds(5))
    timer.setEventHandler { [weak self] in
      guard let self, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: chunk) else {
        return
      }
      // After the file ends, silence until the person stops, as a quiet microphone would.
      if (try? audio.read(into: buffer, frameCount: chunk)) == nil || buffer.frameLength == 0 {
        buffer.frameLength = chunk
        for channel in 0..<Int(format.channelCount) {
          if let data = buffer.floatChannelData?[channel] {
            data.update(repeating: 0, count: Int(chunk))
          }
        }
      }
      self.process(buffer)
    }
    replay = timer
    timer.resume()
  }

  // MARK: - Samples

  private func process(_ buffer: AVAudioPCMBuffer) {
    guard recording, let writer, let converted = convert(buffer), converted.frameLength > 0,
      let channel = converted.int16ChannelData?[0]
    else { return }
    let count = min(Int(converted.frameLength), limitFrames - writer.frames)
    guard count > 0 else { return }
    let samples = UnsafeBufferPointer(start: channel, count: count)
    do {
      try writer.append(samples)
    } catch {
      VoiceLog.note("capture: write failed: \(error)")
      finishByItself()
      return
    }
    power = Self.decibels(samples)
    listener?.append(samples)
    if writer.frames >= limitFrames { finishByItself() }
  }

  private func convert(_ buffer: AVAudioPCMBuffer, ending: Bool = false) -> AVAudioPCMBuffer? {
    if converter?.inputFormat != buffer.format {
      converter = AVAudioConverter(from: buffer.format, to: Self.target)
      converter?.downmix = true
    }
    guard let converter else { return nil }
    let ratio = Self.target.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up) + 64)
    guard let output = AVAudioPCMBuffer(pcmFormat: Self.target, frameCapacity: capacity) else {
      return nil
    }
    let input = OneShotInput(buffer, ending: ending)
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, inputStatus in
      input.next(inputStatus)
    }
    guard status != .error, error == nil else { return nil }
    return output
  }

  private static func decibels(_ samples: UnsafeBufferPointer<Int16>) -> Float {
    guard !samples.isEmpty else { return -160 }
    var sum: Float = 0
    for sample in samples {
      let value = Float(sample) / 32768
      sum += value * value
    }
    let rms = (sum / Float(samples.count)).squareRoot()
    return rms > 0 ? max(-160, 20 * log10(rms)) : -160
  }

  // MARK: - Ending

  /// The capture ended without a stop (the limit, a call, a lost microphone): what was said is
  /// kept and handed on as a finished recording, so it gets transcribed.
  private func finishByItself() {
    guard recording else { return }
    teardown()
    VoiceLog.note("capture: finished by itself at \(writer?.durationMs ?? 0) ms")
    emitStatus(finished: true, error: nil)
  }

  private func teardown() {
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    engine = nil
    replay?.cancel()
    replay = nil
    // The resampler holds a few milliseconds back until it is told the stream ended.
    if recording, let converter, let writer,
      let empty = AVAudioPCMBuffer(pcmFormat: converter.inputFormat, frameCapacity: 1),
      let tail = convert(empty, ending: true), let channel = tail.int16ChannelData?[0]
    {
      let count = min(Int(tail.frameLength), limitFrames - writer.frames)
      if count > 0 { try? writer.append(UnsafeBufferPointer(start: channel, count: count)) }
    }
    converter = nil
    writer?.close()
    listener?.stop()
    listener = nil
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
    if recording {
      recording = false
      VoiceCaptureActivity.ended()
    }
  }

  private func observeSession() {
    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()
    observers.append(
      center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: nil) {
        [weak self] note in
        guard
          let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          AVAudioSession.InterruptionType(rawValue: raw) == .began
        else { return }
        // A call, Siri or an alarm took the microphone: keep what was said up to it.
        self?.queue.async {
          VoiceLog.note("capture: interrupted by the system")
          self?.finishByItself()
        }
      })
    observers.append(
      center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: nil) {
        [weak self] _ in
        self?.queue.async {
          VoiceLog.note("capture: media services were reset")
          self?.finishByItself()
        }
      })
  }

  private func emitStatus(finished: Bool, error: String?) {
    let url = self.url?.absoluteString
    emit(
      event: "recordingStatusUpdate",
      payload: [
        "isFinished": finished,
        "hasError": error != nil,
        "error": error,
        "url": url,
      ] as [String: Any?])
  }

  enum CaptureError: LocalizedError {
    case alreadyRecording
    case noMicrophone

    var errorDescription: String? {
      switch self {
      case .alreadyRecording: return "A recording is already running."
      case .noMicrophone: return "No microphone is available."
      }
    }
  }
}

extension VoiceCaptureRecorder {
  static func inputs() -> [[String: Any]] {
    AVAudioSession.sharedInstance().availableInputs?.map { port in
      ["uid": port.uid, "name": port.portName, "type": port.portType.rawValue]
    } ?? []
  }

  static func setInput(_ uid: String) throws {
    let session = AVAudioSession.sharedInstance()
    if session.currentRoute.inputs.first?.uid == uid, session.preferredInput?.uid == uid { return }
    guard let port = session.availableInputs?.first(where: { $0.uid == uid }) else {
      throw CocoaError(.featureUnsupported)
    }
    try session.setPreferredInput(port)
  }
}

/// Hands `AVAudioConverter` one buffer, then says there's no more for now (or, at the end, that
/// the stream is over, so the resampler gives back what it held).
private final class OneShotInput: @unchecked Sendable {
  private var buffer: AVAudioPCMBuffer?
  private let ending: Bool

  init(_ buffer: AVAudioPCMBuffer, ending: Bool) {
    self.buffer = ending ? nil : buffer
    self.ending = ending
  }

  func next(_ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
    guard let buffer else {
      status.pointee = ending ? .endOfStream : .noDataNow
      return nil
    }
    self.buffer = nil
    status.pointee = .haveData
    return buffer
  }
}

extension AVAudioPCMBuffer {
  /// The tap hands over a buffer it may reuse once the block returns.
  fileprivate func copied() -> AVAudioPCMBuffer? {
    guard frameLength > 0,
      let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameLength)
    else { return nil }
    copy.frameLength = frameLength
    let source = UnsafeMutableAudioBufferListPointer(mutableAudioBufferList)
    let target = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
    for (from, to) in zip(source, target) {
      guard let data = from.mData, let destination = to.mData else { continue }
      memcpy(destination, data, Int(min(from.mDataByteSize, to.mDataByteSize)))
    }
    return copy
  }
}
