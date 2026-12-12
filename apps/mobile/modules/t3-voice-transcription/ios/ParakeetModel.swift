import FluidAudioASR
import Foundation
import Synchronization
import UIKit
import os

enum ParakeetStatus: Equatable {
  case missing
  /// One fraction across the download and the Core ML compile that follows it.
  case downloading(progress: Double, compiling: Bool)
  case ready
  /// Downloaded, but loading it ended the app twice in a row, so dictation doesn't use it
  /// until the person tries again (`ParakeetModel.retry`).
  case setAside

  var record: [String: Any] {
    switch self {
    case .missing: return ["state": "missing"]
    case .ready: return ["state": "ready"]
    case .setAside: return ["state": "set-aside"]
    case .downloading(let progress, let compiling):
      return [
        "state": "downloading",
        "progress": progress,
        "phase": compiling ? "compiling" : "downloading",
      ]
    }
  }
}

struct ParakeetModelMissing: LocalizedError {
  var errorDescription: String? { "Download Parakeet in Settings → Voice first." }
}

struct ParakeetNotEnoughMemory: LocalizedError {
  var errorDescription: String? { "Not enough free memory to load Parakeet. Close other apps and try again." }
}

struct ParakeetSetAside: LocalizedError {
  var errorDescription: String? { "Parakeet stopped T3 Code while loading. Try again in Settings → Voice." }
}

/// Parakeet on this device: Ultra (25 European languages) and V2 (English, the model Hex's
/// keyboard uses). Each downloads once, is shared by every module instance, and is loaded only
/// while dictation uses it.
final class ParakeetModel: Sendable {
  static let ultra = ParakeetModel(
    version: .ultra, downloadShare: 0.4, encoderCompileSeconds: 240, loadMemory: 0, guardName: nil)
  /// V2's encoder is 425 MB on disk and about 1.2 GB once Core ML unpacks it; with the other
  /// three models and a first transcription Hex measured about 1.4 GB. English dictation uses it
  /// by itself once it's ready, so a load that keeps ending the app sets it aside.
  static let v2 = ParakeetModel(
    version: .v2, downloadShare: 0.7, encoderCompileSeconds: 60, loadMemory: 1_400 << 20,
    guardName: "v2")

  private static let idleUnload = Duration.seconds(120)

  private let version: AsrModelVersion
  private let directory: URL
  /// The bytes fill this much of the bar; compiling the models for this device fills the rest.
  private let downloadShare: Double
  /// The encoder's first compile for this device's Neural Engine, which Core ML reports nothing
  /// about until it returns: about ten minutes for Ultra on an iPhone Duo, a minute for V2.
  private let encoderCompileSeconds: Double
  /// Memory a load needs free (`os_proc_available_memory`), or 0 for no check.
  private let loadMemory: UInt64
  /// UserDefaults keys that count loads the app ended during; nil for no guard.
  private let guardKeys: (startedAt: String, interruptions: String)?

  /// A model Core ML is compiling. Its slot eases forward by elapsed time and stops short of its
  /// end. The encoder is nearly all of the first-load cost; the others take seconds.
  private struct Compile {
    let weight: Double
    let seconds: Double
    let start = ContinuousClock.now

    init(model: String, encoderSeconds: Double) {
      let encoder = model.contains("Encoder")
      weight = encoder ? 0.85 : 0.05
      seconds = encoder ? encoderSeconds : 2
    }

    var eased: Double {
      weight * 0.95 * (1 - exp(-((ContinuousClock.now - start) / .seconds(1)) / seconds))
    }
  }

  private struct Download {
    let task: Task<Bool, Error>
    var progress = 0.0
    var compiling = false
    /// The compile share of models already compiled, out of 1.
    var compiled = 0.0
    var current: Compile?

    func compileProgress(downloadShare: Double) -> Double {
      downloadShare + (1 - downloadShare) * min(1, compiled + (current?.eased ?? 0))
    }
  }

  private struct State {
    var download: Download?
    var manager: Task<AsrManager, Error>?
    var unload: Task<Void, Never>?
    /// Transcriptions running now; the model stays loaded until they end.
    var transcribing = 0
    var unloadAfterTranscribing = false
    var setAside = false
  }

  private let state = Mutex(State())
  private let listener = Mutex<(@Sendable (ParakeetStatus) -> Void)?>(nil)

  private init(
    version: AsrModelVersion, downloadShare: Double, encoderCompileSeconds: Double,
    loadMemory: UInt64, guardName: String?
  ) {
    self.version = version
    self.downloadShare = downloadShare
    self.encoderCompileSeconds = encoderCompileSeconds
    self.loadMemory = loadMemory
    directory = AsrModels.defaultCacheDirectory(for: version)
    guardKeys = guardName.map {
      ("t3.parakeet.\($0).loadStartedAt", "t3.parakeet.\($0).loadInterruptions")
    }
    // The weights take 0.6 to 1.4 GB once loaded; give them back rather than be terminated.
    _ = NotificationCenter.default.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil
    ) { [unowned self] _ in
      self.unload(evenWhileRecording: true)
    }
    // Dictation keeps recording in the background, and its transcription needs the model next.
    _ = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil
    ) { [unowned self] _ in
      self.unload(evenWhileRecording: false)
    }
    // A download the app was killed during leaves files that Settings has no Delete for.
    if !AsrModels.modelsExist(at: directory, version: version) {
      try? FileManager.default.removeItem(at: directory)
    }
    noteLaunch()
  }

  var status: ParakeetStatus {
    let (download, setAside) = state.withLock { ($0.download, $0.setAside) }
    if let download {
      return .downloading(progress: download.progress, compiling: download.compiling)
    }
    guard AsrModels.modelsExist(at: directory, version: version) else { return .missing }
    return setAside ? .setAside : .ready
  }

  func setListener(_ next: @escaping @Sendable (ParakeetStatus) -> Void) {
    listener.withLock { $0 = next }
  }

  /// Resolves false when cancelled. A second call joins the download already running.
  func download() async throws -> Bool {
    let task = state.withLock { state in
      if let download = state.download { return download.task }
      let task = Task { try await self.fetch() }
      state.download = Download(task: task)
      return task
    }
    notify()
    return try await task.value
  }

  func cancelDownload() {
    state.withLock { $0.download?.task }?.cancel()
  }

  func delete() async throws {
    unload(evenWhileRecording: true)
    let download = state.withLock { $0.download?.task }
    download?.cancel()
    _ = try? await download?.value
    if FileManager.default.fileExists(atPath: directory.path) {
      try FileManager.default.removeItem(at: directory)
    }
    forgetLoadFailures()
    notify()
  }

  /// Clears a set-aside model so the next dictation tries loading it again.
  func retry() {
    forgetLoadFailures()
    notify()
  }

  func prepare() async throws {
    _ = try await manager()
  }

  func transcribe(_ pcm: Data) async throws -> String {
    let manager = try await manager()
    state.withLock { $0.transcribing += 1 }
    defer { endTranscription() }
    var samples = pcm.withUnsafeBytes { raw in
      (0..<raw.count / 2).map { Float(raw.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self)) / 32768 }
    }
    // FluidAudio refuses under 0.3 s; a tap that short is silence, read as nothing.
    let minimum = ASRConstants.minimumRequiredSamples(forSampleRate: 16_000)
    if samples.count < minimum { samples += [Float](repeating: 0, count: minimum - samples.count) }
    var decoderState = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
    let started = ContinuousClock.now
    let text = try await BackgroundTime.run("Parakeet transcription") {
      try await manager.transcribe(samples, decoderState: &decoderState).text
    }
    VoiceLog.note(
      "parakeet \(version): read \(pcm.count / 32) ms of audio in \(Int((ContinuousClock.now - started) / .milliseconds(1))) ms, \(text.count) characters"
    )
    return text
  }

  private func endTranscription() {
    let release = state.withLock { state in
      state.transcribing -= 1
      guard state.transcribing == 0, state.unloadAfterTranscribing else { return false }
      state.unloadAfterTranscribing = false
      return true
    }
    if release { unload(evenWhileRecording: true) } else { scheduleUnload() }
  }

  private func fetch() async throws -> Bool {
    let ticker = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(1))
        guard let self else { return }
        self.advance { $0.current == nil ? nil : $0.compileProgress(downloadShare: self.downloadShare) }
      }
    }
    defer {
      ticker.cancel()
      state.withLock { $0.download = nil }
      notify()
    }
    do {
      try excludeFromBackup()
      // Compiling here, while Settings shows the bar, keeps the first dictation from waiting
      // on it; Core ML keeps the compiled copy for later loads.
      try await AsrModels.download(to: directory, version: version) { self.report($0) }
      forgetLoadFailures()
      return true
    } catch {
      // Settings only offers Delete for a ready model, so an unfinished download keeps nothing.
      try? FileManager.default.removeItem(at: directory)
      if Task.isCancelled { return false }
      throw error
    }
  }

  /// FluidAudio downloads the repository, then loads each model on its own, which compiles it for
  /// this device: a compile start names the model and an empty name marks it done.
  private func report(_ update: DownloadProgress) {
    let share = downloadShare
    let encoderSeconds = encoderCompileSeconds
    advance { download in
      switch update.phase {
      case .listing:
        return nil
      case .downloading:
        // A repository download fills the first half of FluidAudio's fraction. Each later model
        // re-checks the cache with a download update, which must not move the bar back.
        guard !download.compiling else { return nil }
        return share * min(1, update.fractionCompleted * 2)
      case .compiling(let model) where model.isEmpty:
        download.compiled += download.current?.weight ?? 0
        download.current = nil
        return download.compileProgress(downloadShare: share)
      case .compiling(let model):
        download.compiling = true
        download.current = Compile(model: model, encoderSeconds: encoderSeconds)
        return download.compileProgress(downloadShare: share)
      }
    }
  }

  /// Applies a change to the running download and reports it once the bar moves a whole percent.
  private func advance(_ change: (inout Download) -> Double?) {
    let moved = state.withLock { state in
      guard let before = state.download else { return false }
      var download = before
      if let next = change(&download) { download.progress = max(before.progress, min(1, next)) }
      state.download = download
      return (download.progress * 100).rounded(.down) > (before.progress * 100).rounded(.down)
        || download.compiling != before.compiling
    }
    if moved { notify() }
  }

  private func manager() async throws -> AsrManager {
    let task = try state.withLock { state in
      state.unload?.cancel()
      state.unload = nil
      if let manager = state.manager { return manager }
      if state.setAside { throw ParakeetSetAside() }
      let manager = Task { try await self.load() }
      state.manager = manager
      return manager
    }
    do {
      let manager = try await task.value
      scheduleUnload()
      return manager
    } catch {
      state.withLock { if $0.manager == task { $0.manager = nil } }
      throw error
    }
  }

  private func load() async throws -> AsrManager {
    guard AsrModels.modelsExist(at: directory, version: version) else {
      throw ParakeetModelMissing()
    }
    // 0 means iOS didn't say (the simulator).
    let available = UInt64(max(0, os_proc_available_memory()))
    guard loadMemory == 0 || available == 0 || available >= loadMemory else {
      throw ParakeetNotEnoughMemory()
    }
    // A load that ends the app leaves this mark for the next launch to count.
    if let guardKeys {
      UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: guardKeys.startedAt)
    }
    defer {
      if let guardKeys { UserDefaults.standard.removeObject(forKey: guardKeys.startedAt) }
    }
    let started = ContinuousClock.now
    let manager = try await BackgroundTime.run("Parakeet load") {
      // Preprocessor on the CPU, the rest on the CPU and Neural Engine (FluidAudio's default),
      // never the GPU, which iOS refuses to apps in the background.
      let models = try await AsrModels.load(from: self.directory, version: self.version)
      let manager = AsrManager(config: .default)
      try await manager.loadModels(models)
      return manager
    }
    VoiceLog.note("parakeet \(version): loaded in \(Int((ContinuousClock.now - started) / .milliseconds(1))) ms")
    if let guardKeys { UserDefaults.standard.set(0, forKey: guardKeys.interruptions) }
    return manager
  }

  /// Once per launch: a load still marked as running belonged to a process that ended during it.
  /// The second in a row sets the model aside.
  private func noteLaunch() {
    guard let guardKeys else { return }
    let defaults = UserDefaults.standard
    var interruptions = defaults.integer(forKey: guardKeys.interruptions)
    if defaults.object(forKey: guardKeys.startedAt) != nil {
      defaults.removeObject(forKey: guardKeys.startedAt)
      interruptions += 1
      defaults.set(interruptions, forKey: guardKeys.interruptions)
    }
    if interruptions >= 2 { state.withLock { $0.setAside = true } }
  }

  private func forgetLoadFailures() {
    if let guardKeys { UserDefaults.standard.set(0, forKey: guardKeys.interruptions) }
    state.withLock { $0.setAside = false }
  }

  private func scheduleUnload() {
    state.withLock { state in
      guard let manager = state.manager else { return }
      state.unload?.cancel()
      state.unload = Task {
        try? await Task.sleep(for: Self.idleUnload)
        guard !Task.isCancelled else { return }
        self.state.withLock { state in
          if state.manager == manager, state.transcribing == 0 { state.manager = nil }
        }
      }
    }
  }

  /// Frees the weights unless a transcription is reading them (then once it ends), or, for a
  /// move to the background, while a dictation is still recording.
  private func unload(evenWhileRecording: Bool) {
    if !evenWhileRecording, VoiceCaptureActivity.isRecording { return }
    state.withLock { state in
      if state.transcribing > 0 {
        state.unloadAfterTranscribing = true
        return
      }
      state.manager = nil
      state.unload?.cancel()
      state.unload = nil
    }
  }

  private func notify() {
    let status = self.status
    listener.withLock { $0 }?(status)
  }

  private func excludeFromBackup() throws {
    var root = directory.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try root.setResourceValues(values)
  }
}

/// Asks iOS for time to finish work that started in front, so a transcription that a move to
/// the background interrupts isn't frozen halfway.
enum BackgroundTime {
  static func run<T: Sendable>(_ name: String, _ work: () async throws -> T) async throws -> T {
    let assertion = await BackgroundAssertion(name)
    defer { Task { @MainActor in assertion.end() } }
    return try await work()
  }
}

@MainActor
private final class BackgroundAssertion {
  private var id = UIBackgroundTaskIdentifier.invalid

  init(_ name: String) {
    // iOS ends an app whose background time runs out with the task still open.
    id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
      MainActor.assumeIsolated { self?.end() }
    }
  }

  func end() {
    guard id != .invalid else { return }
    UIApplication.shared.endBackgroundTask(id)
    id = .invalid
  }
}
