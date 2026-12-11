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

/// CEO mode's voice on the phone: one AVAudioEngine for the assistant's speech and, while the user
/// talks (`capture`), the microphone with Apple's voice processing (echo cancellation) in a
/// voice-chat session. Read-aloud plays through a plain playback session and never opens the
/// microphone. Either keeps running with the screen locked (the app declares background audio).
/// The microphone goes out as 40 ms chunks of 24 kHz 16-bit PCM; speech comes in as base64
/// chunks of the same format and plays in order until `clear` drops the queue.
final class CeoVoiceEngine: @unchecked Sendable {
  static let shared = CeoVoiceEngine()

  private let queue = DispatchQueue(label: "t3.ceo-voice.engine", qos: .userInteractive)
  private let playFormat = AVAudioFormat(
    standardFormatWithSampleRate: Double(CeoVoicePcm.sampleRate), channels: 1)
  private let micFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: Double(CeoVoicePcm.sampleRate), channels: 1,
    interleaved: true)

  // The module that hears the engine. Expo sets it on its own threads; the engine's queue and the
  // main thread read it, so it sits behind a lock.
  private let delegateLock = NSLock()
  private weak var delegateStorage: CeoVoiceEngineDelegate?

  // Everything below is touched only on `queue`.
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var cue: AVAudioPlayerNode?
  private var cueBuffer: AVAudioPCMBuffer?
  private var converter: AVAudioConverter?
  private var chunker = PcmChunker()
  private var observers: [NSObjectProtocol] = []
  private var running = false
  private var title = "CEO mode"
  private var capture = true
  private var cueOn = false
  /// When the cue's loop started and stopped, on the system uptime clock. The stop is kept until
  /// the next start, so the last blip's echo is still marked.
  private var cueStartedAt: TimeInterval?
  private var cueStoppedAt: TimeInterval?
  private var interrupted = false
  private var voiceProcessing = false
  /// Speech queued and not yet played back, oldest first. A restart or rebuild schedules it again.
  private var unplayed: [AVAudioPCMBuffer] = []
  private var unplayedFrames = 0
  /// Two minutes of speech; anything past it while the engine stays down is dropped.
  private static let maxUnplayedFrames = CeoVoicePcm.sampleRate * 120
  private var generation = 0
  private var playing = false
  private var rebuildSchedule = RebuildSchedule()
  private var rebuildBudget = RebuildBudget()
  /// The hardware formats the engine was built at: sample rate and channels.
  private var builtInput: (Double, AVAudioChannelCount)?
  private var builtOutput: (Double, AVAudioChannelCount)?

  // Touched only on the main thread.
  private var remoteTargets: [(MPRemoteCommand, Any)] = []
  private var remoteTitle: String?

  private var delegate: CeoVoiceEngineDelegate? {
    delegateLock.lock()
    defer { delegateLock.unlock() }
    return delegateStorage
  }

  /// Hands the engine's events to `module`. A reloaded JS runtime creates its module before the
  /// old one goes away, so the newest wins.
  func attach(_ module: CeoVoiceEngineDelegate) {
    delegateLock.lock()
    delegateStorage = module
    delegateLock.unlock()
  }

  /// A module going away stops the voice, unless a newer module took the engine over.
  func detach(_ module: CeoVoiceEngineDelegate?) {
    delegateLock.lock()
    let current = delegateStorage
    let ours = current == nil || current === module
    if ours { delegateStorage = nil }
    delegateLock.unlock()
    if ours { stop(deactivate: true) }
  }

  static func requestPermission() async -> Bool {
    await withCheckedContinuation { continuation in
      AVAudioApplication.requestRecordPermission { granted in continuation.resume(returning: granted) }
    }
  }

  /// Takes the audio session (voice chat while `capture`, plain playback for read-aloud) and
  /// starts the player, and the microphone while `capture`.
  func start(capture: Bool, title: String) throws -> [String: Any] {
    let processing = try queue.sync { () throws -> Bool in
      if running { stopLocked(deactivate: false) }
      self.capture = capture
      self.title = title
      rebuildBudget = RebuildBudget()
      do {
        try configureSession()
        try buildEngine()
      } catch {
        teardownEngineLocked()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        throw error
      }
      running = true
      observe()
      CeoVoiceLog.note(
        "started, \(capture ? "microphone on" : "read-aloud"), voice processing \(voiceProcessing ? "on" : "off")")
      return voiceProcessing
    }
    DispatchQueue.main.async { [weak self] in self?.syncRemoteCommands() }
    return ["voiceProcessing": processing, "route": Self.routeInfo()]
  }

  /// Stops everything; `deactivate` gives the audio session back, unless another part of the app
  /// (a dictation) already took it.
  func stop(deactivate: Bool) {
    queue.sync { stopLocked(deactivate: deactivate) }
    DispatchQueue.main.async { [weak self] in self?.syncRemoteCommands() }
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
        if cueStartedAt != nil, cueStoppedAt == nil {
          cueStoppedAt = ProcessInfo.processInfo.systemUptime
        }
      }
    }
  }

  /// Turns the microphone on (talk) or off (read-aloud). Read-aloud must not hold the microphone,
  /// so this switches the audio session and rebuilds the engine: a short gap in playback. Returns
  /// whether echo cancellation runs.
  func setCapture(_ on: Bool) throws -> Bool {
    try queue.sync { () throws -> Bool in
      guard on != capture else { return voiceProcessing }
      capture = on
      chunker.reset()
      guard running, !interrupted else { return voiceProcessing }
      try rebuildEngine(reason: on ? "the microphone turned on" : "the microphone turned off")
      return voiceProcessing
    }
  }

  /// The user asked to go on after another app or a call took the audio and never gave it back.
  func resume() throws {
    try queue.sync {
      guard running, interrupted else { return }
      interrupted = false
      do {
        try rebuildEngine(reason: "resumed")
      } catch {
        interrupted = true
        throw error
      }
      delegate?.ceoVoiceInterruption(interrupted: false)
    }
  }

  // MARK: - Session and engine

  private func configureSession() throws {
    let session = AVAudioSession.sharedInstance()
    if capture {
      var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
      #if compiler(>=6.2)
        options.insert(.allowBluetoothHFP)
      #else
        options.insert(.allowBluetooth)
      #endif
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
      try? session.setPreferredIOBufferDuration(0.02)
    } else {
      // No recording category: no microphone indicator, and AirPods keep their stereo profile.
      try session.setCategory(.playback, mode: .spokenAudio, options: [])
    }
    try session.setActive(true)
  }

  private func buildEngine() throws {
    guard let playFormat else { throw EngineError.noFormat }
    let engine = AVAudioEngine()
    voiceProcessing = false
    if capture {
      do {
        try engine.inputNode.setVoiceProcessingEnabled(true)
        voiceProcessing = true
      } catch {
        // Echo cancellation off: speech from the speaker can sound like the user talking.
        CeoVoiceLog.note("voice processing unavailable: \(error.localizedDescription)")
      }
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
    builtInput = nil
    if capture {
      // Only touched while capturing: the input node alone can open the microphone.
      let input = engine.inputNode
      let format = input.outputFormat(forBus: 0)
      guard format.sampleRate > 0, format.channelCount > 0 else {
        teardownEngineLocked()
        throw EngineError.noMicrophone
      }
      builtInput = (format.sampleRate, format.channelCount)
      // nil takes the bus's own format; a format the hardware doesn't run at raises an
      // Objective-C exception Swift can't catch.
      input.installTap(onBus: 0, bufferSize: 1_024, format: nil) { [weak self] buffer, when in
        guard let self, let copy = buffer.ceoVoiceCopy() else { return }
        let end =
          when.isHostTimeValid
          ? AVAudioTime.seconds(forHostTime: when.hostTime) + Double(buffer.frameLength) / buffer.format.sampleRate
          : ProcessInfo.processInfo.systemUptime
        queue.async { self.process(copy, end: end) }
      }
    }
    engine.prepare()
    do {
      try engine.start()
    } catch {
      teardownEngineLocked()
      throw error
    }
    let output = engine.outputNode.outputFormat(forBus: 0)
    builtOutput = (output.sampleRate, output.channelCount)
    playIfRunning(player)
    if cueOn { startCueLocked() }
  }

  private func teardownEngineLocked() {
    if let engine {
      if builtInput != nil { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
    }
    engine = nil
    player = nil
    cue = nil
    if cueStartedAt != nil, cueStoppedAt == nil {
      cueStoppedAt = ProcessInfo.processInfo.systemUptime
    }
    converter = nil
    chunker.reset()
    builtInput = nil
    builtOutput = nil
  }

  private func stopLocked(deactivate: Bool) {
    guard running || engine != nil else { return }
    running = false
    rebuildSchedule.cancel()
    removeObservers()
    dropPlaybackLocked()
    teardownEngineLocked()
    interrupted = false
    cueOn = false
    if deactivate {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    CeoVoiceLog.note(deactivate ? "stopped" : "stopped, audio session left to its new owner")
  }

  /// Builds a fresh engine on a freshly configured session: after a route change, a call or Siri,
  /// a media-services reset, or a switch between talk and read-aloud. Speech not yet played
  /// carries over.
  private func rebuildEngine(reason: String) throws {
    rebuildSchedule.cancel()
    removeObservers()
    generation += 1
    teardownEngineLocked()
    do {
      try configureSession()
      try buildEngine()
    } catch {
      observe()
      CeoVoiceLog.note("engine restart failed (\(reason)): \(error.localizedDescription)")
      throw error
    }
    observe()
    replayUnplayedLocked()
    CeoVoiceLog.note("engine rebuilt: \(reason); \(formatsNote())")
    delegate?.ceoVoiceRoute(Self.routeInfo())
  }

  /// A rebuild the system asked for: limited, and a failure goes to JS as an error.
  @discardableResult
  private func rebuildForSystem(reason: String) -> Bool {
    guard running else { return false }
    do {
      guard rebuildBudget.spend(at: ProcessInfo.processInfo.systemUptime) else {
        throw EngineError.unsettledRoute
      }
      try rebuildEngine(reason: reason)
      return true
    } catch {
      delegate?.ceoVoiceError(error.localizedDescription)
      return false
    }
  }

  /// Starts the same engine again after a change that stopped it at the same formats; a rebuild
  /// if that fails.
  private func restartForSystem() {
    guard running, let engine else { return }
    guard rebuildBudget.spend(at: ProcessInfo.processInfo.systemUptime) else {
      delegate?.ceoVoiceError(EngineError.unsettledRoute.localizedDescription)
      return
    }
    do {
      engine.prepare()
      try engine.start()
    } catch {
      CeoVoiceLog.note("restart failed: \(error.localizedDescription); rebuilding")
      rebuildForSystem(reason: "the engine would not start again")
      return
    }
    replayUnplayedLocked()
    if cueOn { startCueLocked() }
    CeoVoiceLog.note("engine started again; \(formatsNote())")
  }

  private func removeObservers() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
  }

  private func observe() {
    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()
    let interruption = center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: nil) { [weak self] note in
      guard
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let type = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(
        AVAudioSession.InterruptionOptions.init(rawValue:)) ?? []
      self?.queue.async { [weak self] in
        self?.interruption(began: type == .began, shouldResume: options.contains(.shouldResume))
      }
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
        guard let self, running else { return }
        // The old session object is gone; the rebuild configures the new one.
        let wasInterrupted = interrupted
        interrupted = false
        if rebuildForSystem(reason: "media services were reset") {
          if wasInterrupted { delegate?.ceoVoiceInterruption(interrupted: false) }
        } else {
          interrupted = wasInterrupted
        }
      }
    }
    observers = [interruption, routeChange, reset]
    if let engine {
      let configuration = center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
        self?.queue.async { [weak self] in self?.configurationChanged() }
      }
      observers.append(configuration)
    }
  }

  /// The hardware changed under the engine, which may have stopped it. Merged into one rebuild per
  /// burst, which runs once the burst settles, if the engine still needs it then.
  private func configurationChanged() {
    guard running, !interrupted else { return }
    CeoVoiceLog.note(
      "audio configuration changed; engine \(engine?.isRunning == true ? "running" : "stopped"); \(formatsNote())")
    rebuildSchedule.changed(at: ProcessInfo.processInfo.systemUptime)
    queue.asyncAfter(deadline: .now() + RebuildSchedule.settle) { [weak self] in
      guard let self, rebuildSchedule.fire(at: ProcessInfo.processInfo.systemUptime) else { return }
      settleConfigurationChange()
    }
  }

  private func settleConfigurationChange() {
    guard running, !interrupted else { return }
    let engineRunning = engine?.isRunning == true
    switch ConfigurationChange.decide(engineRunning: engineRunning, formatsChanged: formatsChanged()) {
    case .keep:
      CeoVoiceLog.note("audio configuration settled; the engine kept running")
    case .restart:
      restartForSystem()
    case .rebuild:
      rebuildForSystem(reason: "the audio format changed")
    }
  }

  /// The hardware formats now, for the log: no audio, no names.
  private func formatsNote() -> String {
    guard let engine else { return "no engine" }
    let output = engine.outputNode.outputFormat(forBus: 0)
    var note = "out \(Int(output.sampleRate)) Hz \(output.channelCount) ch"
    if builtInput != nil {
      let input = engine.inputNode.outputFormat(forBus: 0)
      note += ", in \(Int(input.sampleRate)) Hz \(input.channelCount) ch"
    }
    return note
  }

  private func formatsChanged() -> Bool {
    guard let engine else { return true }
    let output = engine.outputNode.outputFormat(forBus: 0)
    if let builtOutput, builtOutput != (output.sampleRate, output.channelCount) { return true }
    guard let builtInput else { return false }
    let input = engine.inputNode.outputFormat(forBus: 0)
    return builtInput != (input.sampleRate, input.channelCount)
  }

  /// A stopped engine found while playing: rebuild it, as a configuration change would.
  private func engineStoppedUnexpectedly() {
    guard running, !interrupted, rebuildSchedule.due == nil else { return }
    CeoVoiceLog.note("the engine stopped on its own")
    configurationChanged()
  }

  private func interruption(began: Bool, shouldResume: Bool) {
    guard running else { return }
    if began {
      guard !interrupted else { return }
      // A call, Siri or another app took the microphone and speaker; the system stopped the engine.
      interrupted = true
      rebuildSchedule.cancel()
      dropPlaybackLocked()
      cue?.stop()
      if cueStartedAt != nil, cueStoppedAt == nil {
        cueStoppedAt = ProcessInfo.processInfo.systemUptime
      }
      CeoVoiceLog.note("interrupted by the system")
      delegate?.ceoVoiceInterruption(interrupted: true)
      return
    }
    guard interrupted else { return }
    guard shouldResume else {
      // iOS says not to take the audio back (another app is playing): stay paused for the user.
      CeoVoiceLog.note("the interruption ended without resume; paused")
      return
    }
    interrupted = false
    if rebuildForSystem(reason: "the interruption ended") {
      delegate?.ceoVoiceInterruption(interrupted: false)
    } else {
      interrupted = true
    }
  }

  // MARK: - Microphone

  private func process(_ buffer: AVAudioPCMBuffer, end: Double) {
    guard running, capture, !interrupted, let converted = convert(buffer),
      let channel = converted.int16ChannelData?[0], converted.frameLength > 0
    else { return }
    let samples = UnsafeBufferPointer(start: channel, count: Int(converted.frameLength))
    let chunks = chunker.append(samples)
    let ends = chunker.chunkEnds(
      count: chunks.count, bufferEnd: end, sampleRate: Double(CeoVoicePcm.sampleRate))
    for (chunk, chunkEnd) in zip(chunks, ends) {
      let seconds = Double(chunk.count) / Double(CeoVoicePcm.sampleRate)
      var heardCue = false
      if let cueStartedAt {
        heardCue = WorkingCue.heard(
          chunkStart: chunkEnd - seconds, end: chunkEnd, cueStart: cueStartedAt, cueStop: cueStoppedAt)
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

  /// `play()` on a node whose engine has stopped raises an Objective-C exception Swift can't
  /// catch; a route change can stop the engine at any moment before its notification arrives.
  @discardableResult
  private func playIfRunning(_ node: AVAudioPlayerNode) -> Bool {
    guard engine?.isRunning == true else {
      engineStoppedUnexpectedly()
      return false
    }
    if !node.isPlaying { node.play() }
    return true
  }

  private func enqueueLocked(_ base64: String) {
    guard running, !interrupted, let playFormat,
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
    guard unplayedFrames + Int(buffer.frameLength) <= Self.maxUnplayedFrames else { return }
    unplayed.append(buffer)
    unplayedFrames += Int(buffer.frameLength)
    if !playing {
      playing = true
      delegate?.ceoVoicePlayback(playing: true)
    }
    // While the engine is down the speech waits in `unplayed` for the restart.
    guard let player, engine?.isRunning == true else {
      engineStoppedUnexpectedly()
      return
    }
    schedule(buffer, on: player)
    playIfRunning(player)
  }

  private func schedule(_ buffer: AVAudioPCMBuffer, on player: AVAudioPlayerNode) {
    let scheduledIn = generation
    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.queue.async { self?.played(scheduledIn) }
    }
  }

  /// One player plays its buffers in order, so each callback is for the oldest unplayed one.
  private func played(_ scheduledIn: Int) {
    guard scheduledIn == generation, !unplayed.isEmpty else { return }
    unplayedFrames -= Int(unplayed.removeFirst().frameLength)
    if unplayed.isEmpty, playing {
      playing = false
      delegate?.ceoVoicePlayback(playing: false)
    }
  }

  /// After a restart or rebuild: the speech not yet played starts again on the running player.
  /// The buffer cut off by the stop plays again from its start, at most a chunk of repeat.
  private func replayUnplayedLocked() {
    generation += 1
    guard let player, engine?.isRunning == true else { return }
    player.stop()
    for buffer in unplayed { schedule(buffer, on: player) }
    playIfRunning(player)
  }

  private func clearLocked() {
    dropPlaybackLocked()
    if running, !interrupted, let player { playIfRunning(player) }
  }

  /// Drops queued speech: buffers stopped here report back under the old generation and are ignored.
  private func dropPlaybackLocked() {
    generation += 1
    unplayed = []
    unplayedFrames = 0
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
    guard playIfRunning(cue) else { return }
    cueStartedAt = ProcessInfo.processInfo.systemUptime
    cueStoppedAt = nil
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

  /// On the main thread: the lock screen and headset controls exist exactly while the voice runs,
  /// whatever order starts and stops reach here in.
  private func syncRemoteCommands() {
    let wanted = queue.sync { running ? title : nil }
    if let wanted {
      if remoteTitle == nil { registerRemoteCommands() }
      if remoteTitle != wanted {
        remoteTitle = wanted
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
          MPMediaItemPropertyTitle: wanted,
          MPNowPlayingInfoPropertyPlaybackRate: 1.0,
        ]
      }
    } else {
      unregisterRemoteCommands()
    }
  }

  /// A headset press (AirPods, wired remotes) or the lock screen's buttons; JS decides what each does.
  private func registerRemoteCommands() {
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
  }

  private func unregisterRemoteCommands() {
    for (command, target) in remoteTargets {
      command.removeTarget(target)
      command.isEnabled = false
    }
    remoteTargets = []
    if remoteTitle != nil {
      remoteTitle = nil
      MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }
  }

  enum EngineError: LocalizedError {
    case noFormat
    case noMicrophone
    case unsettledRoute

    var errorDescription: String? {
      switch self {
      case .noFormat: return "The audio format could not be created."
      case .noMicrophone: return "No microphone is available."
      case .unsettledRoute: return "The audio route kept changing."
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
