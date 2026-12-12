// Live words while dictation records. Adapted from Hex's AppleLiveTranscriber and
// LiveTranscriptAccumulator (ios/HEXKeyboard/AppleLiveTranscriber.swift and
// ios/HEXShared/LiveDictation.swift at anomalyco/hex 5f009c9), MIT License, Copyright (c) 2026
// Christopher Langton. See THIRD_PARTY_NOTICES.md.
import AVFoundation
import CoreMedia
import Foundation
import Speech
import Synchronization

/// The words heard so far: `settled` ones the recogniser won't change again, then the
/// `tentative` tail it still may.
struct LiveWordsUpdate: Sendable, Equatable {
  var settled = ""
  var tentative = ""
}

/// A recogniser's results as one transcript: a final result settles its words and the latest
/// volatile one is the tentative tail (`SpeechTranscriber` replaces its volatile result each time
/// and never revisits a final one).
struct LiveWordsAccumulator {
  private var finals: [String] = []
  private(set) var words = LiveWordsUpdate()

  mutating func apply(_ text: String, isFinal: Bool) -> LiveWordsUpdate {
    if isFinal {
      finals.append(text)
      words = LiveWordsUpdate(settled: Self.joined(finals), tentative: "")
    } else {
      words.tentative = text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return words
  }

  static func joined(_ segments: [String]) -> String {
    segments
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
      .joined(separator: " ")
  }
}

/// Starts live words for one recording when Apple's speech model for the person's first
/// language is already on the iPhone. When it isn't, asks iOS to download it in the background
/// (once per launch) and shows no words for this recording. Only ever a preview: the inserted
/// text is the full recording's transcription.
enum LiveWords {
  static func listener(onUpdate: @escaping @Sendable (LiveWordsUpdate) -> Void) -> VoiceCaptureListener? {
    guard #available(iOS 26, *) else { return nil }
    guard SpeechTranscriber.isAvailable else {
      VoiceLog.note("live words: speech transcription isn't available on this device")
      return nil
    }
    guard let recorded = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: Double(WavWriter.sampleRate), channels: 1,
      interleaved: true)
    else { return nil }
    return AppleLiveWords(inputFormat: recorded, onUpdate: onUpdate)
  }

  static let assetRequest = Mutex(false)
}

@available(iOS 26, *)
private final class AppleLiveWords: VoiceCaptureListener, @unchecked Sendable {
  /// Audio held while the recogniser gets ready; past this it gives up for this recording.
  private static let maximumPendingSeconds = 6.0

  private struct State {
    var stopped = false
    var analyzerFormat: AVAudioFormat?
    var converter: AVAudioConverter?
    var pending: [[Int16]] = []
    var pendingFrames = 0
    var fedFrames: AVAudioFramePosition = 0
    var analyzer: SpeechAnalyzer?
    var accumulator = LiveWordsAccumulator()
  }

  private let state = Locked(State())
  /// The recorder's samples: 16 kHz mono 16-bit.
  private let inputFormat: AVAudioFormat
  private let input: AsyncStream<AnalyzerInput>
  private let continuation: AsyncStream<AnalyzerInput>.Continuation
  private let onUpdate: @Sendable (LiveWordsUpdate) -> Void
  private var setup: Task<Void, Never>?
  private var reading: Task<Void, Never>?

  init(inputFormat: AVAudioFormat, onUpdate: @escaping @Sendable (LiveWordsUpdate) -> Void) {
    self.inputFormat = inputFormat
    self.onUpdate = onUpdate
    (input, continuation) = AsyncStream.makeStream(
      of: AnalyzerInput.self, bufferingPolicy: .bufferingNewest(128))
    setup = Task { [weak self] in await self?.start() }
  }

  private func start() async {
    let started = ContinuousClock.now
    let identifier = Locale.preferredLanguages.first ?? Locale.current.identifier
    guard
      let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: identifier))
    else {
      return giveUp("no speech model for \(identifier)")
    }
    let transcriber = SpeechTranscriber(
      locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults],
      attributeOptions: [])
    let status = await AssetInventory.status(forModules: [transcriber])
    guard status == .installed else {
      requestAssets(for: transcriber, status: status, locale: locale)
      return giveUp("\(locale.identifier) model not on this device (\(status))")
    }
    guard let prepared = await prepareAnalyzer(for: transcriber, locale: locale) else { return }
    let (analyzer, format) = prepared
    reading = Task { [weak self] in
      do {
        for try await result in transcriber.results {
          self?.receive(String(result.text.characters), isFinal: result.isFinal)
        }
      } catch {
        self?.giveUp("results failed: \(error)")
      }
    }
    do {
      try await analyzer.start(inputSequence: input)
    } catch {
      return giveUp("start failed: \(error)")
    }
    feedHeldAudio()
    VoiceLog.note(
      "live words: \(locale.identifier) ready in \(Int((ContinuousClock.now - started) / .milliseconds(1))) ms, \(Int(format.sampleRate)) Hz"
    )
  }

  /// The analyzer, prepared and kept in `state`; nil when this recording gets no live words.
  private func prepareAnalyzer(
    for transcriber: SpeechTranscriber, locale: Locale
  ) async -> (SpeechAnalyzer, AVAudioFormat)? {
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
      giveUp("no audio format for \(locale.identifier)")
      return nil
    }
    let analyzer = SpeechAnalyzer(
      modules: [transcriber],
      options: SpeechAnalyzer.Options(priority: .userInitiated, modelRetention: .whileInUse))
    do {
      try await analyzer.prepareToAnalyze(in: format)
    } catch {
      giveUp("prepare failed: \(error)")
      return nil
    }
    let inputFormat = self.inputFormat
    let ready = state.withLock { state -> Bool in
      guard !state.stopped else { return false }
      state.analyzer = analyzer
      state.analyzerFormat = format
      if format != inputFormat {
        state.converter = AVAudioConverter(from: inputFormat, to: format)
      }
      return true
    }
    guard ready else {
      await analyzer.cancelAndFinishNow()
      return nil
    }
    return (analyzer, format)
  }

  /// Audio recorded while the analyzer was getting ready.
  private func feedHeldAudio() {
    let held = state.withLock { state -> [[Int16]] in
      defer {
        state.pending = []
        state.pendingFrames = 0
      }
      return state.pending
    }
    for chunk in held {
      chunk.withUnsafeBufferPointer { feed($0) }
    }
  }

  func append(_ samples: UnsafeBufferPointer<Int16>) {
    let ready = state.withLock { state -> Bool in
      guard !state.stopped else { return false }
      guard state.analyzerFormat != nil else {
        state.pending.append(Array(samples))
        state.pendingFrames += samples.count
        return false
      }
      return true
    }
    if ready {
      feed(samples)
    } else if state.withLock({ !$0.stopped && Double($0.pendingFrames) / Double(WavWriter.sampleRate) > Self.maximumPendingSeconds }) {
      giveUp("not ready after \(Int(Self.maximumPendingSeconds)) s of audio")
    }
  }

  func stop() {
    let analyzer = state.withLock { state -> SpeechAnalyzer? in
      guard !state.stopped else { return nil }
      state.stopped = true
      state.pending = []
      state.converter = nil
      defer { state.analyzer = nil }
      return state.analyzer
    }
    continuation.finish()
    setup?.cancel()
    reading?.cancel()
    if let analyzer { Task { await analyzer.cancelAndFinishNow() } }
  }

  private func feed(_ samples: UnsafeBufferPointer<Int16>) {
    guard !samples.isEmpty,
      let source = AVAudioPCMBuffer(
        pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(samples.count))
    else { return }
    source.frameLength = AVAudioFrameCount(samples.count)
    if let target = source.int16ChannelData?[0], let base = samples.baseAddress {
      target.update(from: base, count: samples.count)
    }
    let inputRate = inputFormat.sampleRate
    let prepared = state.withLock { state -> (AVAudioPCMBuffer, CMTime)? in
      guard !state.stopped, let format = state.analyzerFormat else { return nil }
      var buffer = source
      if let converter = state.converter {
        let capacity = AVAudioFrameCount(
          (Double(samples.count) * format.sampleRate / inputRate).rounded(.up) + 64)
        guard let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
          return nil
        }
        let once = LiveWordsOneShot(source)
        var error: NSError?
        converter.convert(to: converted, error: &error) { _, status in once.next(status) }
        guard error == nil, converted.frameLength > 0 else { return nil }
        buffer = converted
      }
      let start = CMTime(value: state.fedFrames, timescale: CMTimeScale(format.sampleRate))
      state.fedFrames += AVAudioFramePosition(buffer.frameLength)
      return (buffer, start)
    }
    guard let (buffer, start) = prepared else { return }
    continuation.yield(AnalyzerInput(buffer: buffer, bufferStartTime: start))
  }

  private func receive(_ text: String, isFinal: Bool) {
    let update = state.withLock { state -> LiveWordsUpdate? in
      guard !state.stopped else { return nil }
      return state.accumulator.apply(text, isFinal: isFinal)
    }
    if let update { onUpdate(update) }
  }

  private func giveUp(_ reason: String) {
    let wasRunning = state.withLock { !$0.stopped }
    guard wasRunning else { return }
    VoiceLog.note("live words: none for this recording: \(reason)")
    stop()
  }

  /// The model isn't on the device yet: iOS downloads it in the background, and a later
  /// recording shows words once it's in.
  private func requestAssets(for transcriber: SpeechTranscriber, status: AssetInventory.Status, locale: Locale) {
    guard status == .supported || status == .downloading else { return }
    let first = LiveWords.assetRequest.withLock { requested -> Bool in
      defer { requested = true }
      return !requested
    }
    guard first else { return }
    Task.detached(priority: .background) {
      do {
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
          try await request.downloadAndInstall()
        }
        VoiceLog.note("live words: \(locale.identifier) model installed")
      } catch {
        VoiceLog.note("live words: \(locale.identifier) model download failed: \(error)")
        LiveWords.assetRequest.withLock { $0 = false }
      }
    }
  }
}

private final class LiveWordsOneShot: @unchecked Sendable {
  private var buffer: AVAudioPCMBuffer?

  init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }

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
