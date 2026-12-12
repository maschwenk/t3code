import AVFoundation

// The voice engine itself on an iOS simulator: real AVAudioEngine, AVAudioSession and playback,
// with engines that the system stops, or that refuse to start, the way hardware does.

var failures = 0

func check(_ passed: Bool, _ message: String) {
  print(passed ? "ok   \(message)" : "FAIL \(message)")
  if !passed { failures += 1 }
}

/// Polls `condition` until it holds or `seconds` pass.
func waitFor(_ seconds: Double, _ condition: () -> Bool) -> Bool {
  let deadline = Date().addingTimeInterval(seconds)
  while Date() < deadline {
    if condition() { return true }
    Thread.sleep(forTimeInterval: 0.01)
  }
  return condition()
}

/// What the module hears from the engine, in order.
final class Recorder: CeoVoiceEngineDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var log: [(event: String, at: Date)] = []

  var events: [String] { lock.withLock { log.map(\.event) } }
  var lastAt: Date? { lock.withLock { log.last?.at } }

  func ceoVoiceMic(pcm: String, level: Double, durationMs: Double, heardCue: Bool) {}
  func ceoVoicePlayback(playing: Bool) { record(playing ? "playing" : "stopped") }
  func ceoVoiceRemoteCommand(_ command: String) {}
  func ceoVoiceInterruption(interrupted: Bool, echoCancellation: Bool) {
    record(interrupted ? "paused" : "resumed, echo cancellation \(echoCancellation ? "on" : "off")")
  }
  func ceoVoiceRoute(_ route: [String: Any]) {}
  func ceoVoiceError(_ message: String) { record("error: \(message)") }

  private func record(_ event: String) {
    lock.withLock { log.append((event, Date())) }
  }
}

enum TestFailure: LocalizedError {
  case refused

  var errorDescription: String? { "The test engine refused to start." }
}

/// An engine the voice builds, misbehaving on request.
final class TestEngine: AVAudioEngine, @unchecked Sendable {
  private(set) var starts = 0
  /// Runs inside start(), once the engine started: the system stopping it, or a call arriving.
  var whileStarting: ((TestEngine) -> Void)?
  /// start() throws, as when the route the engine was built for went away.
  var refuseStart = false

  override func start() throws {
    starts += 1
    if refuseStart { throw TestFailure.refused }
    try super.start()
    whileStarting?(self)
  }

  /// What a route change does: the system stops the engine, which fires its players' callbacks at
  /// once, then posts the change.
  func routeChange() {
    stop()
    NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: self)
  }
}

/// Makes the voice's engines and keeps them, so a check can reach the one running.
final class Engines: @unchecked Sendable {
  private let lock = NSLock()
  private var made: [TestEngine] = []
  /// Sets up the n-th engine made, counting from 0.
  var prepare: (TestEngine, Int) -> Void = { _, _ in }

  var count: Int { lock.withLock { made.count } }
  var last: TestEngine? { lock.withLock { made.last } }

  func make() -> AVAudioEngine {
    let engine = TestEngine()
    let index = lock.withLock { () -> Int in
      made.append(engine)
      return made.count - 1
    }
    prepare(engine, index)
    return engine
  }
}

/// `ms` of a quiet tone as the server sends speech: base64 16-bit PCM at 24 kHz.
func speech(ms: Int) -> String {
  let samples = (0..<(CeoVoicePcm.sampleRate * ms / 1_000)).map { Int16(600 * sin(Double($0) * 0.12)) }
  return CeoVoicePcm.base64(samples[...])
}

func postInterruption(began: Bool, shouldResume: Bool = false) {
  var info: [AnyHashable: Any] = [
    AVAudioSessionInterruptionTypeKey: (began ? AVAudioSession.InterruptionType.began : .ended).rawValue
  ]
  if shouldResume {
    info[AVAudioSessionInterruptionOptionKey] = AVAudioSession.InterruptionOptions.shouldResume.rawValue
  }
  NotificationCenter.default.post(
    name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance(), userInfo: info)
}

func voice(_ engines: Engines, _ recorder: Recorder) throws -> CeoVoiceEngine {
  let voice = CeoVoiceEngine(makeEngine: engines.make)
  voice.attach(recorder)
  _ = try voice.start(capture: false, title: "Engine tests")
  return voice
}

func changeWhileStarting() throws {
  let engines = Engines()
  engines.prepare = { engine, index in
    guard index == 0 else { return }
    engine.whileStarting = { started in
      if started.starts == 1 { started.routeChange() }
    }
  }
  let recorder = Recorder()
  let voice = try voice(engines, recorder)
  check(
    waitFor(1.5) { engines.last?.isRunning == true },
    "an engine the system stops as it starts is started again")
  check(engines.count == 1 && engines.last?.starts == 2, "the same engine, not a new one")
  voice.enqueue(speech(ms: 200))
  check(waitFor(1) { recorder.events.contains("playing") }, "and it plays speech")
  check(waitFor(2) { recorder.events.last == "stopped" }, "to the end")
  check(!recorder.events.contains { $0.hasPrefix("error") }, "with no error: \(recorder.events)")
  voice.stop(deactivate: true)
}

func speechWhileDown() throws {
  let engines = Engines()
  let recorder = Recorder()
  let voice = try voice(engines, recorder)
  engines.last?.routeChange()
  voice.enqueue(speech(ms: 300))
  Thread.sleep(forTimeInterval: 0.1)
  check(!recorder.events.contains("playing"), "speech that arrives while the engine is down is not reported as playing")
  check(waitFor(1.5) { recorder.events.contains("playing") }, "it plays once the engine runs again")
  check(waitFor(2) { recorder.events == ["playing", "stopped"] }, "to the end: \(recorder.events)")
  voice.stop(deactivate: true)
}

func routeChangeMidSentence() throws {
  let engines = Engines()
  let recorder = Recorder()
  let voice = try voice(engines, recorder)
  for _ in 0..<10 { voice.enqueue(speech(ms: 100)) }
  check(waitFor(1) { recorder.events == ["playing"] }, "a second of speech plays")
  Thread.sleep(forTimeInterval: 0.3)
  let changedAt = Date()
  engines.last?.routeChange()
  check(
    waitFor(3) { recorder.events.count == 4 },
    "a route change mid-sentence: not playing while the engine is down, then playing to the end: \(recorder.events)")
  let replayed = (recorder.lastAt ?? changedAt).timeIntervalSince(changedAt)
  check(replayed > 0.6, "the rest of the sentence played after the restart (ended \(replayed) s after the change)")
  voice.stop(deactivate: true)
}

func failedRestart() throws {
  let engines = Engines()
  engines.prepare = { engine, index in engine.refuseStart = index > 0 }
  let recorder = Recorder()
  let voice = try voice(engines, recorder)
  voice.enqueue(speech(ms: 2_000))
  check(waitFor(1) { recorder.events == ["playing"] }, "speech plays")
  engines.last?.refuseStart = true
  engines.last?.routeChange()
  check(
    waitFor(2) { recorder.events.contains { $0.hasPrefix("error") } },
    "an engine that won't start again, nor a new one, ends in an error")
  check(
    recorder.events == ["playing", "stopped", "error: The test engine refused to start."],
    "after playback was reported stopped: \(recorder.events)")
  voice.enqueue(speech(ms: 200))
  Thread.sleep(forTimeInterval: 0.3)
  check(recorder.events.count == 3, "speech after giving up is not reported as playing")
  voice.stop(deactivate: true)
}

func reloadedRuntime() throws {
  let engines = Engines()
  let old = Recorder()
  let voice = try voice(engines, old)
  check(engines.last?.isRunning == true, "the old runtime's call runs")
  let new = Recorder()
  voice.attach(new)
  check(engines.last?.isRunning == false, "a reloaded runtime's module stops the call the old runtime left")
  _ = try voice.start(capture: false, title: "Engine tests")
  voice.detach(old)
  check(engines.last?.isRunning == true, "the old module going away leaves the new runtime's call running")
  voice.detach(new)
  check(engines.last?.isRunning == false, "the new module going away stops it")
}

func callDuringRebuild() throws {
  let engines = Engines()
  engines.prepare = { engine, index in
    if index == 1 { engine.whileStarting = { _ in postInterruption(began: true) } }
  }
  let recorder = Recorder()
  let voice = try voice(engines, recorder)
  NotificationCenter.default.post(
    name: AVAudioSession.mediaServicesWereResetNotification, object: AVAudioSession.sharedInstance())
  check(
    waitFor(1.5) { recorder.events.contains("paused") },
    "a call that starts while the engine is rebuilt pauses the voice: \(recorder.events)")
  postInterruption(began: false, shouldResume: true)
  check(
    waitFor(1.5) { recorder.events.contains("resumed, echo cancellation on") },
    "when the call ends the voice takes the audio back: \(recorder.events)")
  check(engines.last?.isRunning == true, "on a running engine")
  voice.stop(deactivate: true)
}

func catcher() {
  let raised = T3CeoVoiceCatchException { _ = NSArray().object(at: 1) }
  check(raised?.name == .rangeException, "an Objective-C exception comes back instead of crashing")
  check(T3CeoVoiceCatchException {} == nil, "a block that raises nothing returns nil")
}

do {
  try changeWhileStarting()
  try speechWhileDown()
  try routeChangeMidSentence()
  try failedRestart()
  try reloadedRuntime()
  try callDuringRebuild()
} catch {
  check(false, "a start threw: \(error.localizedDescription)")
}
catcher()
if failures > 0 {
  print("\(failures) engine checks failed")
  exit(1)
}
print("ceo-voice engine tests passed")
