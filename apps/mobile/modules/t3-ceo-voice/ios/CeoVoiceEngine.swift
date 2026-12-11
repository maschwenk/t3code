import AVFoundation
import MediaPlayer
import os

protocol CeoVoiceEngineDelegate: AnyObject {
  func ceoVoiceMic(pcm: String, level: Double, durationMs: Double, heardCue: Bool)
  func ceoVoicePlayback(playing: Bool)
  func ceoVoiceRemoteCommand(_ command: String)
  /// `echoCancellation`: false only when the audio came back with the microphone open and no echo
  /// cancellation.
  func ceoVoiceInterruption(interrupted: Bool, echoCancellation: Bool)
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
  /// Makes each engine; the engine tests hand in engines that stop or fail the way hardware does.
  private let makeEngine: () -> AVAudioEngine

  // The module that hears the engine. Expo sets it on its own threads; the engine's queue and the
  // main thread read it, so it sits behind a lock.
  private let delegateLock = NSLock()
  private weak var delegateStorage: CeoVoiceEngineDelegate?

  // What the lock screen should show: written on `queue`, read on the main thread, so the main
  // thread never waits behind the engine's work.
  private let remoteLock = NSLock()
  private var remoteWantedStorage: String?

  // Everything below is touched only on `queue`.
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var cue: AVAudioPlayerNode?
  private var cueBuffer: AVAudioPCMBuffer?
  private var converter: AVAudioConverter?
  private var chunker = PcmChunker()
  /// Interruptions, route changes and media resets: from the start of a call to its stop.
  private var sessionObservers: [NSObjectProtocol] = []
  /// The current engine's configuration changes: from before it starts to its teardown.
  private var engineObserver: NSObjectProtocol?
  private var running = false
  /// Automatic restarts ran out or failed, and JS has the error; nothing restarts until a new start.
  private var gaveUp = false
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
  /// Bumped whenever the player's scheduled buffers stop counting: callbacks carry the generation
  /// they were scheduled in, and older ones are ignored.
  private var generation = 0
  /// What JS was last told: true only while the engine runs and speech is playing.
  private var playing = false
  private var rebuildSchedule = RebuildSchedule()
  private var rebuildBudget = RebuildBudget()
  /// The hardware formats the engine was built at: sample rate and channels.
  private var builtInput: (Double, AVAudioChannelCount)?
  private var builtOutput: (Double, AVAudioChannelCount)?

  // Touched only on the main thread.
  private var remoteTargets: [(MPRemoteCommand, Any)] = []
  private var remoteTitle: String?

  init(makeEngine: @escaping () -> AVAudioEngine = { AVAudioEngine() }) {
    self.makeEngine = makeEngine
  }

  private var delegate: CeoVoiceEngineDelegate? {
    delegateLock.lock()
    defer { delegateLock.unlock() }
    return delegateStorage
  }

  /// Hands the engine's events to `module`. A new module's JS runtime has no voice call yet, so a
  /// call still running was left by a runtime that reloaded, and it stops here.
  func attach(_ module: CeoVoiceEngineDelegate) {
    delegateLock.lock()
    delegateStorage = module
    delegateLock.unlock()
    stop(deactivate: true)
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
      if running || engine != nil { stopLocked(deactivate: false) }
      self.capture = capture
      self.title = title
      rebuildBudget = RebuildBudget()
      gaveUp = false
      // Before anything starts: a call can take the audio while the session activates.
      observeSession()
      do {
        try configureSession()
        try buildEngine()
      } catch {
        removeSessionObservers()
        teardownEngineLocked()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        throw error
      }
      running = true
      publishRemoteCommandsLocked()
      CeoVoiceLog.note(
        "started, \(capture ? "microphone on" : "read-aloud"), voice processing \(voiceProcessing ? "on" : "off")")
      if engine?.isRunning != true { engineStoppedUnexpectedly() }
      return voiceProcessing
    }
    return ["voiceProcessing": processing, "route": Self.routeInfo()]
  }

  /// Stops everything; `deactivate` gives the audio session back, unless another part of the app
  /// (a dictation) already took it.
  func stop(deactivate: Bool) {
    queue.sync { stopLocked(deactivate: deactivate) }
  }

  /// Queues assistant speech, base64 16-bit mono PCM at 24 kHz, behind what is already queued.
  func enqueue(_ base64: String) {
    queue.async { [weak self] in self?.enqueueLocked(base64) }
  }

  /// Stops playback now and drops everything queued.
  func clear() {
    queue.async { [weak self] in self?.dropPlaybackLocked() }
  }

  func setCue(_ on: Bool) {
    queue.async { [weak self] in
      guard let self else { return }
      cueOn = on
      if on {
        startCueLocked()
      } else {
        cue?.stop()
        markCueStoppedLocked()
      }
    }
  }

  /// Turns the microphone on (talk) or off (read-aloud). Read-aloud must not hold the microphone,
  /// so this switches the audio session and rebuilds the engine: a short gap in playback. Returns
  /// false only when the microphone is now open without echo cancellation. While a call or another
  /// app has the audio, the switch waits for the audio to come back, and the interruption's end
  /// reports echo cancellation then.
  func setCapture(_ on: Bool) throws -> Bool {
    try queue.sync { () throws -> Bool in
      let live = running && !interrupted
      guard on != capture else { return !live || echoCancellationLocked() }
      capture = on
      chunker.reset()
      guard live else { return true }
      try rebuildEngine(reason: on ? "the microphone turned on" : "the microphone turned off")
      return echoCancellationLocked()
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
      delegate?.ceoVoiceInterruption(interrupted: false, echoCancellation: echoCancellationLocked())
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
    let engine = makeEngine()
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
    // Before the start: the start itself can report a change that stops the engine at once.
    engineObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
    ) { [weak self] _ in
      self?.queue.async { [weak self] in self?.configurationChanged() }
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
    if cueOn { startCueLocked() }
  }

  private func teardownEngineLocked() {
    if let engineObserver { NotificationCenter.default.removeObserver(engineObserver) }
    engineObserver = nil
    if let engine {
      if builtInput != nil { engine.inputNode.removeTap(onBus: 0) }
      engine.stop()
    }
    engine = nil
    player = nil
    cue = nil
    markCueStoppedLocked()
    converter = nil
    chunker.reset()
    builtInput = nil
    builtOutput = nil
  }

  private func stopLocked(deactivate: Bool) {
    guard running || engine != nil else { return }
    running = false
    gaveUp = false
    rebuildSchedule.cancel()
    removeSessionObservers()
    dropPlaybackLocked()
    teardownEngineLocked()
    interrupted = false
    cueOn = false
    if deactivate {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    publishRemoteCommandsLocked()
    CeoVoiceLog.note(deactivate ? "stopped" : "stopped, audio session left to its new owner")
  }

  /// Builds a fresh engine on a freshly configured session: after a route change, a call or Siri,
  /// a media-services reset, or a switch between talk and read-aloud. Speech not yet played
  /// carries over. The session's observers stay registered throughout.
  private func rebuildEngine(reason: String) throws {
    rebuildSchedule.cancel()
    // The old player's stop fires its callbacks; they belong to the old generation.
    generation += 1
    teardownEngineLocked()
    do {
      try configureSession()
      try buildEngine()
    } catch {
      haltPlaybackLocked()
      CeoVoiceLog.note("engine restart failed (\(reason)): \(error.localizedDescription)")
      throw error
    }
    CeoVoiceLog.note("engine rebuilt: \(reason); \(formatsNote())")
    replayUnplayedLocked()
    delegate?.ceoVoiceRoute(Self.routeInfo())
  }

  /// Brings the engine back for the system: the same engine started again, or a new one built.
  /// Limited per minute; when it can't, the voice gives up and JS gets the error, so it stops.
  @discardableResult
  private func recoverLocked(rebuild: Bool, reason: String) -> Bool {
    guard running, !gaveUp else { return false }
    guard rebuildBudget.spend(at: ProcessInfo.processInfo.systemUptime) else {
      giveUpLocked(EngineError.unsettledRoute)
      return false
    }
    if !rebuild, let engine {
      do {
        engine.prepare()
        try engine.start()
        CeoVoiceLog.note("engine started again; \(formatsNote())")
        replayUnplayedLocked()
        if cueOn { startCueLocked() }
        return true
      } catch {
        // The same attempt goes on as a rebuild: one route change spends one restart.
        CeoVoiceLog.note("restart failed: \(error.localizedDescription); rebuilding")
      }
    }
    do {
      try rebuildEngine(reason: reason)
      return true
    } catch {
      giveUpLocked(error)
      return false
    }
  }

  private func giveUpLocked(_ error: Error) {
    gaveUp = true
    rebuildSchedule.cancel()
    dropPlaybackLocked()
    CeoVoiceLog.note("gave up on the engine: \(error.localizedDescription)")
    delegate?.ceoVoiceError(error.localizedDescription)
  }

  private func removeSessionObservers() {
    for observer in sessionObservers { NotificationCenter.default.removeObserver(observer) }
    sessionObservers = []
  }

  private func observeSession() {
    removeSessionObservers()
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
        // The old engine is gone with the media services; the rebuild configures the session again.
        let wasInterrupted = interrupted
        interrupted = false
        if recoverLocked(rebuild: true, reason: "media services were reset") {
          if wasInterrupted {
            delegate?.ceoVoiceInterruption(interrupted: false, echoCancellation: echoCancellationLocked())
          }
        } else {
          interrupted = wasInterrupted
        }
      }
    }
    sessionObservers = [interruption, routeChange, reset]
  }

  /// The hardware changed under the engine, which may have stopped it. Merged into one restart or
  /// rebuild per burst, which runs once the burst settles, if the engine still needs it then.
  private func configurationChanged() {
    guard running, !interrupted, !gaveUp else { return }
    let engineRunning = engine?.isRunning == true
    CeoVoiceLog.note(
      "audio configuration changed; engine \(engineRunning ? "running" : "stopped"); \(formatsNote())")
    if !engineRunning { haltPlaybackLocked() }
    rebuildSchedule.changed(at: ProcessInfo.processInfo.systemUptime)
    queue.asyncAfter(deadline: .now() + RebuildSchedule.settle) { [weak self] in
      guard let self, rebuildSchedule.fire(at: ProcessInfo.processInfo.systemUptime) else { return }
      settleConfigurationChange()
    }
  }

  private func settleConfigurationChange() {
    guard running, !interrupted, !gaveUp else { return }
    let engineRunning = engine?.isRunning == true
    if !engineRunning { haltPlaybackLocked() }
    switch ConfigurationChange.decide(engineRunning: engineRunning, formatsChanged: formatsChanged()) {
    case .keep:
      CeoVoiceLog.note("audio configuration settled; the engine kept running")
    case .restart:
      recoverLocked(rebuild: false, reason: "the engine would not start again")
    case .rebuild:
      recoverLocked(rebuild: true, reason: "the audio format changed")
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

  /// A stopped engine found while playing: restart it, as a configuration change would.
  private func engineStoppedUnexpectedly() {
    guard running, !interrupted, !gaveUp, rebuildSchedule.due == nil else { return }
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
      markCueStoppedLocked()
      CeoVoiceLog.note("interrupted by the system")
      delegate?.ceoVoiceInterruption(interrupted: true, echoCancellation: true)
      return
    }
    guard interrupted else { return }
    guard shouldResume else {
      // iOS says not to take the audio back (another app is playing): stay paused for the user.
      CeoVoiceLog.note("the interruption ended without resume; paused")
      return
    }
    interrupted = false
    if recoverLocked(rebuild: true, reason: "the interruption ended") {
      delegate?.ceoVoiceInterruption(interrupted: false, echoCancellation: echoCancellationLocked())
    } else {
      interrupted = true
    }
  }

  /// False only while the microphone is open without echo cancellation.
  private func echoCancellationLocked() -> Bool {
    !capture || voiceProcessing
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

  /// `play()` on a node whose engine has stopped raises an Objective-C exception, and a route
  /// change can stop the engine between the check and the call, so the exception is caught and
  /// counts as the stop.
  @discardableResult
  private func playIfRunning(_ node: AVAudioPlayerNode) -> Bool {
    guard engine?.isRunning == true else {
      engineStoppedUnexpectedly()
      return false
    }
    if node.isPlaying { return true }
    if let exception = T3CeoVoiceCatchException({ node.play() }) {
      CeoVoiceLog.note("play refused: \(exception.reason ?? exception.name.rawValue)")
      engineStoppedUnexpectedly()
      return false
    }
    return true
  }

  private func enqueueLocked(_ base64: String) {
    guard running, !interrupted, !gaveUp, let playFormat,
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
    // While the engine is down the speech waits in `unplayed` for the restart, not playing.
    guard let player, engine?.isRunning == true else {
      engineStoppedUnexpectedly()
      return
    }
    schedule(buffer, on: player)
    if playIfRunning(player) { setPlayingLocked(true) }
  }

  private func schedule(_ buffer: AVAudioPCMBuffer, on player: AVAudioPlayerNode) {
    let scheduledIn = generation
    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.queue.async { self?.played(scheduledIn) }
    }
  }

  /// One running player plays its buffers in order, so each callback is for the oldest unplayed
  /// one. A stopping engine fires all of its player's callbacks at once, in any order, for buffers
  /// that never played: those leave the speech queued for the restart.
  private func played(_ scheduledIn: Int) {
    guard scheduledIn == generation, engine?.isRunning == true, !unplayed.isEmpty else { return }
    unplayedFrames -= Int(unplayed.removeFirst().frameLength)
    if unplayed.isEmpty { setPlayingLocked(false) }
  }

  /// After a restart or rebuild: the speech not yet played starts again on the running player.
  /// The buffer cut off by the stop plays again from its start, at most a chunk of repeat.
  private func replayUnplayedLocked() {
    generation += 1
    guard let player, engine?.isRunning == true else {
      engineStoppedUnexpectedly()
      return
    }
    player.stop()
    guard !unplayed.isEmpty else { return }
    for buffer in unplayed { schedule(buffer, on: player) }
    if playIfRunning(player) { setPlayingLocked(true) }
  }

  /// The engine stopped under the speech: it stays queued for the restart, and stops counting as
  /// playing. Callbacks the stop fired belong to the old generation.
  private func haltPlaybackLocked() {
    generation += 1
    player?.stop()
    cue?.stop()
    markCueStoppedLocked()
    setPlayingLocked(false)
  }

  /// Drops queued speech: buffers stopped here report back under the old generation and are ignored.
  private func dropPlaybackLocked() {
    generation += 1
    unplayed = []
    unplayedFrames = 0
    player?.stop()
    setPlayingLocked(false)
  }

  private func setPlayingLocked(_ next: Bool) {
    guard playing != next else { return }
    playing = next
    delegate?.ceoVoicePlayback(playing: next)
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

  private func markCueStoppedLocked() {
    if cueStartedAt != nil, cueStoppedAt == nil {
      cueStoppedAt = ProcessInfo.processInfo.systemUptime
    }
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

  /// On `queue`, after `running` or `title` changed: the main thread catches up.
  private func publishRemoteCommandsLocked() {
    remoteLock.lock()
    remoteWantedStorage = running ? title : nil
    remoteLock.unlock()
    DispatchQueue.main.async { [weak self] in self?.syncRemoteCommands() }
  }

  /// On the main thread: the lock screen and headset controls exist exactly while the voice runs,
  /// whatever order starts and stops reach here in.
  private func syncRemoteCommands() {
    remoteLock.lock()
    let wanted = remoteWantedStorage
    remoteLock.unlock()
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
