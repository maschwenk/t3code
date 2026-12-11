// A throwaway app that answers three questions about an iPhone simulator (agent-sim on Linux):
// does Core ML run, does Apple's SpeechAnalyzer run (from a file and live from the microphone),
// and does the microphone deliver audio. Every result is a line of text on screen and in
// Documents/smoke.txt.
import AVFoundation
import CoreML
import Speech
import SwiftUI

@main
struct SimSmokeApp: App {
  @StateObject private var runner = Runner()

  var body: some Scene {
    WindowGroup {
      VStack(alignment: .leading, spacing: 8) {
        HStack {
          Button("Core ML") { Task { await runner.coreML() } }
          Button("Speech file") { Task { await runner.speechFile() } }
        }
        HStack {
          Button("Mic 8s") { Task { await runner.micTest(seconds: 8) } }
          Button("Live speech 15s") { Task { await runner.liveSpeech(seconds: 15) } }
        }
        HStack {
          Button("Legacy speech") { Task { await runner.legacySpeech() } }
          Button("Dictation file") { Task { await runner.dictationFile() } }
        }
        ScrollView {
          VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(runner.lines.enumerated()), id: \.offset) { _, line in
              Text(line).font(.system(size: 12, design: .monospaced))
            }
          }
        }
      }
      .padding()
      .task { await runner.startup() }
    }
  }
}

final class LevelMeter: @unchecked Sendable {
  private let lock = NSLock()
  private var frames = 0
  private var sumSquares = 0.0
  private var peak: Float = 0

  func add(_ buffer: AVAudioPCMBuffer) {
    guard let channel = buffer.floatChannelData?[0] else { return }
    let count = Int(buffer.frameLength)
    var squares = 0.0
    var bufferPeak: Float = 0
    for index in 0..<count {
      let sample = channel[index]
      squares += Double(sample * sample)
      bufferPeak = max(bufferPeak, abs(sample))
    }
    lock.lock()
    frames += count
    sumSquares += squares
    peak = max(peak, bufferPeak)
    lock.unlock()
  }

  var summary: String {
    lock.lock()
    defer { lock.unlock() }
    let rms = frames > 0 ? (sumSquares / Double(frames)).squareRoot() : 0
    let rmsDb = rms > 0 ? 20 * log10(rms) : -999
    let peakDb = peak > 0 ? 20 * log10(Double(peak)) : -999
    return String(format: "%d frames, rms %.1f dBFS, peak %.1f dBFS", frames, rmsDb, peakDb)
  }
}

@MainActor
final class Runner: ObservableObject {
  @Published var lines: [String] = []
  private var started = false

  func log(_ line: String) {
    lines.append(line)
    print("SMOKE \(line)")
    let file = URL.documentsDirectory.appending(path: "smoke.txt")
    let text = lines.joined(separator: "\n") + "\n"
    try? text.write(to: file, atomically: true, encoding: .utf8)
  }

  func startup() async {
    guard !started else { return }
    started = true
    log("device: \(UIDevice.current.systemName) \(UIDevice.current.systemVersion)")
    await coreML()
    await speechFile()
    log("startup done")
  }

  // MARK: Core ML

  func coreML() async {
    guard let url = Bundle.main.url(forResource: "Tiny", withExtension: "mlmodelc") else {
      log("coreml: Tiny.mlmodelc missing from the bundle")
      return
    }
    let expected = (try? String(contentsOf: Bundle.main.url(forResource: "expected", withExtension: "txt")!, encoding: .utf8))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? "?"
    let units: [(String, MLComputeUnits)] = [
      ("cpuOnly", .cpuOnly), ("cpuAndGPU", .cpuAndGPU), ("cpuAndNeuralEngine", .cpuAndNeuralEngine), ("all", .all),
    ]
    for (name, unit) in units {
      let start = Date()
      do {
        let configuration = MLModelConfiguration()
        configuration.computeUnits = unit
        let model = try await MLModel.load(contentsOf: url, configuration: configuration)
        let loaded = Date().timeIntervalSince(start)
        let input = try MLMultiArray(shape: [1, 64], dataType: .float32)
        for index in 0..<64 { input[index] = NSNumber(value: Float(index % 7) / 7) }
        let features = try MLDictionaryFeatureProvider(dictionary: ["x": MLFeatureValue(multiArray: input)])
        let predicted = Date()
        let output = try await model.prediction(from: features)
        let ran = Date().timeIntervalSince(predicted)
        let value = output.featureValue(for: "out")?.multiArrayValue?[0].doubleValue ?? .nan
        log(String(format: "coreml %@: OK out=%.4f expected=%@ load %.0f ms predict %.1f ms", name, value, expected, loaded * 1000, ran * 1000))
      } catch {
        log("coreml \(name): FAILED \(error)")
      }
    }
    if let package = Bundle.main.url(forResource: "Tiny", withExtension: "mlpackage") {
      let start = Date()
      do {
        let compiled = try await MLModel.compileModel(at: package)
        log(String(format: "coreml compile on device: OK %@ in %.0f ms", compiled.lastPathComponent, Date().timeIntervalSince(start) * 1000))
      } catch {
        log("coreml compile on device: FAILED \(error)")
      }
    }
  }

  // MARK: SpeechAnalyzer

  private func transcriber(_ locale: Locale, volatile: Bool) -> SpeechTranscriber {
    SpeechTranscriber(
      locale: locale,
      transcriptionOptions: [],
      reportingOptions: volatile ? [.volatileResults] : [],
      attributeOptions: []
    )
  }

  /// The en-US transcriber with its assets installed, or nil (logged).
  private func readyLocale() async -> Locale? {
    log("speech: SpeechTranscriber.isAvailable=\(SpeechTranscriber.isAvailable)")
    let supported = await SpeechTranscriber.supportedLocales
    let installed = await SpeechTranscriber.installedLocales
    log("speech: \(supported.count) supported locales, \(installed.count) installed")
    guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) else {
      log("speech: en-US not supported")
      return nil
    }
    let module = transcriber(locale, volatile: false)
    let status = await AssetInventory.status(forModules: [module])
    log("speech: en-US asset status \(status)")
    if status == .installed { return locale }
    let start = Date()
    do {
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
        log("speech: downloading en-US assets")
        try await request.downloadAndInstall()
      }
      log(String(format: "speech: assets ready in %.0f s, status %@", Date().timeIntervalSince(start), "\(await AssetInventory.status(forModules: [module]))"))
      return locale
    } catch {
      log("speech: asset install FAILED after \(Int(Date().timeIntervalSince(start))) s: \(error)")
      return nil
    }
  }

  /// DictationTranscriber, Apple's fallback module where SpeechTranscriber is unavailable.
  func dictationFile() async {
    guard let locale = await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: "en-US")) else {
      log("dictation file: en-US not supported")
      return
    }
    let module = DictationTranscriber(locale: locale, preset: .longDictation)
    let status = await AssetInventory.status(forModules: [module])
    log("dictation file: en-US asset status \(status)")
    if status != .installed {
      let start = Date()
      do {
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
          try await request.downloadAndInstall()
        }
        log(String(format: "dictation file: assets ready in %.0f s", Date().timeIntervalSince(start)))
      } catch {
        log("dictation file: asset install FAILED \(error)")
        return
      }
    }
    guard let url = Bundle.main.url(forResource: "speech", withExtension: "wav") else { return }
    let start = Date()
    do {
      let audioFile = try AVAudioFile(forReading: url)
      let analyzer = SpeechAnalyzer(modules: [module])
      let collector = Task { () throws -> [String] in
        var texts: [String] = []
        for try await result in module.results where result.isFinal {
          texts.append(String(result.text.characters))
        }
        return texts
      }
      if let last = try await analyzer.analyzeSequence(from: audioFile) {
        try await analyzer.finalizeAndFinish(through: last)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      let text = try await collector.value.joined(separator: " ")
      log(String(format: "dictation file: OK in %.1f s: \"%@\"", Date().timeIntervalSince(start), text))
    } catch {
      log("dictation file: FAILED \(error)")
    }
  }

  func legacySpeech() async {
    let dictationLocales = await DictationTranscriber.supportedLocales
    log("dictation: DictationTranscriber \(dictationLocales.count) supported locales")
    let status = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
    }
    log("legacy: authorization \(status.rawValue)")
    guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) else {
      log("legacy: no en-US recognizer")
      return
    }
    log("legacy: isAvailable=\(recognizer.isAvailable) supportsOnDevice=\(recognizer.supportsOnDeviceRecognition)")
    guard let url = Bundle.main.url(forResource: "speech", withExtension: "wav") else { return }
    for onDevice in [true, false] {
      let request = SFSpeechURLRecognitionRequest(url: url)
      request.requiresOnDeviceRecognition = onDevice
      let start = Date()
      do {
        let text: String = try await withCheckedThrowingContinuation { continuation in
          var finished = false
          recognizer.recognitionTask(with: request) { result, error in
            if finished { return }
            if let error {
              finished = true
              continuation.resume(throwing: error)
            } else if let result, result.isFinal {
              finished = true
              continuation.resume(returning: result.bestTranscription.formattedString)
            }
          }
        }
        log(String(format: "legacy onDevice=%@: OK in %.1f s: \"%@\"", "\(onDevice)", Date().timeIntervalSince(start), text))
      } catch {
        log("legacy onDevice=\(onDevice): FAILED \(error)")
      }
    }
  }

  func speechFile() async {
    guard let locale = await readyLocale() else { return }
    guard let url = Bundle.main.url(forResource: "speech", withExtension: "wav") else {
      log("speech file: speech.wav missing")
      return
    }
    let start = Date()
    do {
      let audioFile = try AVAudioFile(forReading: url)
      let module = transcriber(locale, volatile: false)
      let analyzer = SpeechAnalyzer(modules: [module])
      let collector = Task { () throws -> [String] in
        var texts: [String] = []
        for try await result in module.results where result.isFinal {
          texts.append(String(result.text.characters))
        }
        return texts
      }
      if let last = try await analyzer.analyzeSequence(from: audioFile) {
        try await analyzer.finalizeAndFinish(through: last)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      let text = try await collector.value.joined(separator: " ")
      log(String(format: "speech file: OK in %.1f s: \"%@\"", Date().timeIntervalSince(start), text))
    } catch {
      log("speech file: FAILED \(error)")
    }
  }

  // MARK: Microphone

  private func activateSession() -> Bool {
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
      try session.setActive(true)
      return true
    } catch {
      log("mic: audio session FAILED \(error)")
      return false
    }
  }

  func micTest(seconds: Double) async {
    let granted = await AVAudioApplication.requestRecordPermission()
    log("mic: record permission \(granted)")
    guard activateSession() else { return }
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    log("mic: input \(format.sampleRate) Hz, \(format.channelCount) ch")
    let meter = LevelMeter()
    input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, _ in meter.add(buffer) }
    do {
      try engine.start()
    } catch {
      log("mic: engine FAILED \(error)")
      return
    }
    log("mic: listening \(Int(seconds)) s")
    try? await Task.sleep(for: .seconds(seconds))
    engine.stop()
    input.removeTap(onBus: 0)
    log("mic: \(meter.summary)")
  }

  func liveSpeech(seconds: Double) async {
    guard let locale = await readyLocale() else { return }
    let granted = await AVAudioApplication.requestRecordPermission()
    guard granted, activateSession() else {
      log("live: no microphone (permission \(granted))")
      return
    }
    let module = transcriber(locale, volatile: true)
    let analyzer = SpeechAnalyzer(modules: [module])
    guard let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
      log("live: no audio format for the analyzer")
      return
    }
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let inputFormat = input.outputFormat(forBus: 0)
    guard let converter = AVAudioConverter(from: inputFormat, to: analyzerFormat) else {
      log("live: no converter \(inputFormat) -> \(analyzerFormat)")
      return
    }
    let (stream, builder) = AsyncStream<AnalyzerInput>.makeStream()
    let meter = LevelMeter()
    input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { buffer, _ in
      meter.add(buffer)
      let ratio = analyzerFormat.sampleRate / inputFormat.sampleRate
      let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 1024
      guard let converted = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: capacity) else { return }
      var consumed = false
      var error: NSError?
      converter.convert(to: converted, error: &error) { _, status in
        if consumed {
          status.pointee = .noDataNow
          return nil
        }
        consumed = true
        status.pointee = .haveData
        return buffer
      }
      if error == nil, converted.frameLength > 0 {
        builder.yield(AnalyzerInput(buffer: converted))
      }
    }
    let collector = Task { () throws -> (String, Int) in
      var finals: [String] = []
      var volatileCount = 0
      for try await result in module.results {
        if result.isFinal {
          finals.append(String(result.text.characters))
        } else {
          volatileCount += 1
        }
      }
      return (finals.joined(separator: " "), volatileCount)
    }
    do {
      try await analyzer.start(inputSequence: stream)
      try engine.start()
      log("live: listening \(Int(seconds)) s (analyzer \(analyzerFormat.sampleRate) Hz)")
      try await Task.sleep(for: .seconds(seconds))
      engine.stop()
      input.removeTap(onBus: 0)
      builder.finish()
      try await analyzer.finalizeAndFinishThroughEndOfInput()
      let (text, volatileCount) = try await collector.value
      log("live: \(meter.summary); \(volatileCount) volatile results; final \"\(text)\"")
    } catch {
      engine.stop()
      builder.finish()
      collector.cancel()
      log("live: FAILED \(error)")
    }
  }
}
