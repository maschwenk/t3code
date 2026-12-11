import AVFoundation
import MediaPlayer
import os

protocol CeoVoiceEngineDelegate: AnyObject {
  func ceoVoiceMic(pcm: String, level: Double, durationMs: Double, heardCue: Bool)
  func ceoVoicePlayback(playing: Bool)
  func ceoVoiceRemoteCommand(_ command: String)
  func ceoVoiceInterruption(interrupted: Bool)
  func ceoVoiceRoute(_ route: [String: Any])
  func ceoVoiceError(_ message: String)
}

/// Events and timings only, never audio or words: the system log, and in simulator builds also
/// Library/Caches/ceo-voice.log, since a simulator on Linux can't show the system log.
enum CeoVoiceLog {
  private static let logger = Logger(subsystem: "com.t3tools.t3code", category: "ceo-voice")
  private static let fileQueue = DispatchQueue(label: "t3.ceo-voice.log")

  static func note(_ message: String) {
    logger.notice("\(message, privacy: .public)")
    #if targetEnvironment(simulator)
      fileQueue.async { append(message) }
    #endif
  }

  private static func append(_ message: String) {
    guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return }
    let url = caches.appendingPathComponent("ceo-voice.log")
    let line = Data("\(ISO8601DateFormatter().string(from: Date())) \(message)\n".utf8)
    if let handle = try? FileHandle(forWritingTo: url) {
      handle.seekToEndOfFile()
      handle.write(line)
      try? handle.close()
    } else {
      try? line.write(to: url)
    }
  }
}

/// Hands `AVAudioConverter` one buffer, then says there is no more for now.
private final class OneShotInput: @unchecked Sendable {
  private var buffer: AVAudioPCMBuffer?

  init(_ buffer: AVAudioPCMBuffer) {
    self.buffer = buffer
  }

  func next(_ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
    guard let buffer else {
      status.pointee = .noDataNow
      return nil
    }
    self.buffer = nil
    status.pointee = .haveData
    return buffer
  }
}

/// CEO mode's voice on the phone: one AVAudioEngine with Apple's voice processing (echo
/// cancellation) for both the microphone and the assistant's speech, in a voice-chat session that
/// keeps running with the screen locked (the app declares background audio). The microphone goes
/// out as 40 ms chunks of 24 kHz 16-bit PCM; speech comes in as base64 chunks of the same format
/// and plays in order until `clear` drops the queue.
final class CeoVoiceEngine: @unchecked Sendable {
  static let shared = CeoVoiceEngine()

  weak var delegate: CeoVoiceEngineDelegate?

  private let queue = DispatchQueue(label: "t3.ceo-voice.engine", qos: .userInteractive)
  private let playFormat = AVAudioFormat(
    standardFormatWithSampleRate: Double(CeoVoicePcm.sampleRate), channels: 1)
  private let micFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: Double(CeoVoicePcm.sampleRate), channels: 1,
    interleaved: true)

  // Everything below is touched only on `queue`.
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var cue: AVAudioPlayerNode?
  private var cueBuffer: AVAudioPCMBuffer?
  private var converter: AVAudioConverter?
  private var chunker = PcmChunker()
  private var observers: [NSObjectProtocol] = []
  private var running = false
  private var capture = true
  private var cueOn = false
  /// When the cue's loop started, on the system uptime clock; nil while it is off.
  private var cueStartedAt: TimeInterval?
  private var interrupted = false
  private var voiceProcessing = false
  private var scheduled = 0
  private var generation = 0
  private var playing = false
  private var rebuilds = 0
  private var lastRebuild = Date.distantPast

  // Touched only on the main thread.
  private var remoteTargets: [(MPRemoteCommand, Any)] = []

  static func requestPermission() async -> Bool {
    await withCheckedContinuation { continuation in
      AVAudioApplication.requestRecordPermission { granted in continuation.resume(returning: granted) }
    }
  }

  /// Takes the audio session for voice chat and starts the microphone and the player.
  func start(capture: Bool, title: String) throws -> [String: Any] {
    let processing = try queue.sync { () throws -> Bool in
      if running { stopLocked() }
      self.capture = capture
      rebuilds = 0
      try configureSession()
      do {
        try buildEngine()
      } catch {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        throw error
      }
      running = true
      observe()
      CeoVoiceLog.note("started, voice processing \(voiceProcessing ? "on" : "off")")
      return voiceProcessing
    }
    DispatchQueue.main.async { [weak self] in self?.registerRemoteCommands(title: title) }
    return ["voiceProcessing": processing, "route": Self.routeInfo()]
  }

  /// Stops everything and gives the audio session back.
  func stop() {
    queue.sync { stopLocked() }
    DispatchQueue.main.async { [weak self] in self?.unregisterRemoteCommands() }
  }

  /// Queues assistant speech, base64 16-bit mono PCM at 24 kHz, behind what is already queued.
  func enqueue(_ base64: String) {
    queue.async { [weak self] in self?.enqueueLocked(base64) }
  }

  /// Stops playback now and drops everything queued.
  func clear() {
    queue.async { [weak self] in self?.clearLocked() }
  }

  func setCue(_ on: Bool) {
    queue.async { [weak self] in
      guard let self else { return }
      cueOn = on
      if on {
        startCueLocked()
      } else {
        cue?.stop()
        cueStartedAt = nil
      }
    }
  }

  /// Read-aloud sends no microphone audio; the engine keeps running so unmuting is instant.
  func setCapture(_ on: Bool) {
    queue.async { [weak self] in
      guard let self else { return }
      capture = on
      chunker.reset()
    }
  }

  // MARK: - Session and engine

  private func configureSession() throws {
    let session = AVAudioSession.sharedInstance()
    var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
    #if compiler(>=6.2)
      options.insert(.allowBluetoothHFP)
    #else
      options.insert(.allowBluetooth)
    #endif
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
    try? session.setPreferredIOBufferDuration(0.02)
    try session.setActive(true)
  }

  private func buildEngine() throws {
    guard let playFormat else { throw EngineError.noFormat }
    let engine = AVAudioEngine()
    voiceProcessing = false
    do {
      try engine.inputNode.setVoiceProcessingEnabled(true)
      voiceProcessing = true
    } catch {
      // Echo cancellation off: speech from the speaker can sound like the user talking.
      CeoVoiceLog.note("voice processing unavailable: \(error.localizedDescription)")
    }
    let player = AVAudioPlayerNode()
    let cue = AVAudioPlayerNode()
    engine.attach(player)
    engine.attach(cue)
    engine.connect(player, to: engine.mainMixerNode, format: playFormat)
    engine.connect(cue, to: engine.mainMixerNode, format: playFormat)
    self.engine = engine
    self.player = player
    self.cue = cue
    converter = nil
    chunker.reset()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      teardownEngineLocked()
      throw EngineError.noMicrophone
    }
    // nil takes the bus's own format; a format the hardware doesn't run at raises an
    // Objective-C exception Swift can't catch.
    input.installTap(onBus: 0, bufferSize: 1_024, format: nil) { [weak self] buffer, _ in
      guard let self, let copy = buffer.ceoVoiceCopy() else { return }
      queue.async { self.process(copy) }
    }
    engine.prepare()
    do {
      try engine.start()
    } catch {
      teardownEngineLocked()
      throw error
    }
    player.play()
    if cueOn { startCueLocked() }
  }

  private func teardownEngineLocked() {
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    engine = nil
    player = nil
    cue = nil
    cueStartedAt = nil
    converter = nil
    chunker.reset()
  }

  private func stopLocked() {
    guard running || engine != nil else { return }
    running = false
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
    dropPlaybackLocked()
    teardownEngineLocked()
    interrupted = false
    cueOn = false
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    CeoVoiceLog.note("stopped")
  }

  /// A route change, a call ending or a media-services reset leaves the engine stopped or stale.
  private func rebuild(reason: String) {
    guard running, !interrupted else { return }
    // Starting an engine can itself report a configuration change; one rebuild covers both.
    if Date().timeIntervalSince(lastRebuild) < 0.3 { return }
    lastRebuild = Date()
    rebuilds += 1
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
    dropPlaybackLocked()
    teardownEngineLocked()
    do {
      guard rebuilds <= 30 else { throw EngineError.noMicrophone }
      try AVAudioSession.sharedInstance().setActive(true)
      try buildEngine()
      observe()
      CeoVoiceLog.note("engine restarted: \(reason)")
      delegate?.ceoVoiceRoute(Self.routeInfo())
    } catch {
      observe()
      CeoVoiceLog.note("engine restart failed (\(reason)): \(error.localizedDescription)")
      delegate?.ceoVoiceError(error.localizedDescription)
    }
  }

  private func observe() {
    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()
    let interruption = center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: nil) { [weak self] note in
      guard
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let type = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      self?.queue.async { self?.interruption(began: type == .began) }
    }
    let routeChange = center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: nil) { [weak self] _ in
      let route = Self.routeInfo()
      self?.queue.async { [weak self] in
        guard let self, running else { return }
        delegate?.ceoVoiceRoute(route)
      }
    }
    let reset = center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: nil) { [weak self] _ in
      self?.queue.async { [weak self] in
        guard let self else { return }
        // The old session object is gone: configure the new one before rebuilding.
        try? configureSession()
        rebuild(reason: "media services were reset")
      }
    }
    observers = [interruption, routeChange, reset]
    if let engine {
      let configuration = center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
        self?.queue.async { self?.rebuild(reason: "the audio route changed") }
      }
      observers.append(configuration)
    }
  }

  private func interruption(began: Bool) {
    guard running else { return }
    if began {
      guard !interrupted else { return }
      // A call or Siri took the microphone and speaker; the system stopped the engine.
      interrupted = true
      dropPlaybackLocked()
      cue?.stop()
      cueStartedAt = nil
      CeoVoiceLog.note("interrupted by the system")
      delegate?.ceoVoiceInterruption(interrupted: true)
      return
    }
    guard interrupted else { return }
    interrupted = false
    lastRebuild = Date.distantPast
    rebuild(reason: "the interruption ended")
    delegate?.ceoVoiceInterruption(interrupted: false)
  }

  // MARK: - Microphone

  private func process(_ buffer: AVAudioPCMBuffer) {
    guard running, capture, !interrupted, let converted = convert(buffer),
      let channel = converted.int16ChannelData?[0], converted.frameLength > 0
    else { return }
    let samples = UnsafeBufferPointer(start: channel, count: Int(converted.frameLength))
    let now = ProcessInfo.processInfo.systemUptime
    for chunk in chunker.append(samples) {
      let seconds = Double(chunk.count) / Double(CeoVoicePcm.sampleRate)
      var heardCue = false
      if let cueStartedAt {
        heardCue = WorkingCue.heard(chunkStart: now - seconds, end: now, cueStart: cueStartedAt)
      }
      delegate?.ceoVoiceMic(
        pcm: CeoVoicePcm.base64(chunk),
        level: CeoVoicePcm.level(chunk),
        durationMs: seconds * 1_000,
        heardCue: heardCue)
    }
  }

  private func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard let micFormat else { return nil }
    if converter?.inputFormat != buffer.format {
      converter = AVAudioConverter(from: buffer.format, to: micFormat)
      converter?.downmix = true
    }
    guard let converter else { return nil }
    let ratio = micFormat.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up) + 64)
    guard let output = AVAudioPCMBuffer(pcmFormat: micFormat, frameCapacity: capacity) else {
      return nil
    }
    let input = OneShotInput(buffer)
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, inputStatus in
      input.next(inputStatus)
    }
    guard status != .error, error == nil else { return nil }
    return output
  }

  // MARK: - Playback

  private func enqueueLocked(_ base64: String) {
    guard running, !interrupted, let player, let playFormat,
      let samples = CeoVoicePcm.floats(fromBase64: base64),
      let buffer = AVAudioPCMBuffer(
        pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(samples.count)),
      let channel = buffer.floatChannelData?[0]
    else { return }
    buffer.frameLength = AVAudioFrameCount(samples.count)
    samples.withUnsafeBufferPointer { source in
      guard let base = source.baseAddress else { return }
      channel.update(from: base, count: samples.count)
    }
    let scheduledIn = generation
    scheduled += 1
    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.queue.async { self?.played(scheduledIn) }
    }
    if !player.isPlaying { player.play() }
    if !playing {
      playing = true
      delegate?.ceoVoicePlayback(playing: true)
    }
  }

  private func played(_ scheduledIn: Int) {
    guard scheduledIn == generation else { return }
    scheduled = max(0, scheduled - 1)
    if scheduled == 0, playing {
      playing = false
      delegate?.ceoVoicePlayback(playing: false)
    }
  }

  private func clearLocked() {
    dropPlaybackLocked()
    if running, !interrupted { player?.play() }
  }

  /// Drops queued speech: buffers stopped here report back under the old generation and are ignored.
  private func dropPlaybackLocked() {
    generation += 1
    scheduled = 0
    player?.stop()
    if playing {
      playing = false
      delegate?.ceoVoicePlayback(playing: false)
    }
  }

  private func startCueLocked() {
    guard running, !interrupted, let cue, let playFormat else { return }
    if cueBuffer == nil {
      let samples = WorkingCue.period(sampleRate: playFormat.sampleRate)
      if let buffer = AVAudioPCMBuffer(
        pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(samples.count)),
        let channel = buffer.floatChannelData?[0] {
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
          guard let base = source.baseAddress else { return }
          channel.update(from: base, count: samples.count)
        }
        cueBuffer = buffer
      }
    }
    guard let cueBuffer else { return }
    cue.stop()
    cue.scheduleBuffer(cueBuffer, at: nil, options: .loops)
    cue.play()
    cueStartedAt = ProcessInfo.processInfo.systemUptime
  }

  // MARK: - Route and headset

  static func routeInfo() -> [String: Any] {
    let route = AVAudioSession.sharedInstance().currentRoute
    let output = route.outputs.first
    let headsetTypes: Set<AVAudioSession.Port> = [
      .headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE, .usbAudio,
    ]
    return [
      "output": output?.portName ?? "",
      "outputType": output?.portType.rawValue ?? "",
      "input": route.inputs.first?.portName ?? "",
      "headphones": route.outputs.contains { headsetTypes.contains($0.portType) },
    ]
  }

  /// A headset press (AirPods, wired remotes) or the lock screen's play button wakes the voice.
  private func registerRemoteCommands(title: String) {
    unregisterRemoteCommands()
    let center = MPRemoteCommandCenter.shared()
    let commands: [(MPRemoteCommand, String)] = [
      (center.togglePlayPauseCommand, "togglePlayPause"),
      (center.playCommand, "play"),
      (center.pauseCommand, "pause"),
    ]
    for (command, name) in commands {
      command.isEnabled = true
      let target = command.addTarget { [weak self] _ in
        self?.delegate?.ceoVoiceRemoteCommand(name)
        return .success
      }
      remoteTargets.append((command, target))
    }
    MPNowPlayingInfoCenter.default().nowPlayingInfo = [
      MPMediaItemPropertyTitle: title,
      MPNowPlayingInfoPropertyPlaybackRate: 1.0,
    ]
  }

  private func unregisterRemoteCommands() {
    guard !remoteTargets.isEmpty else { return }
    for (command, target) in remoteTargets { command.removeTarget(target) }
    remoteTargets = []
    MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
  }

  enum EngineError: LocalizedError {
    case noFormat
    case noMicrophone

    var errorDescription: String? {
      switch self {
      case .noFormat: return "The audio format could not be created."
      case .noMicrophone: return "No microphone is available."
      }
    }
  }
}

extension AVAudioPCMBuffer {
  /// The tap hands over a buffer it may reuse once the block returns.
  fileprivate func ceoVoiceCopy() -> AVAudioPCMBuffer? {
    guard frameLength > 0, let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameLength)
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
