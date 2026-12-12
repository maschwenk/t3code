import AudioToolbox
import ExpoModulesCore
import Foundation
import HexDictationCleanup

public class T3VoiceTranscriptionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3VoiceTranscription")

    Events("onParakeetModel", "onParakeetV2Model", "onLiveWords", "onCleanupModel")

    Constant("hasDictationPanel") { true }
    View(DictationPanelView.self) {
      Events("onCancel", "onFinish")
      Prop("content") { (view: DictationPanelView, content: [String: String]) in
        view.apply(content)
      }
    }

    // A reloaded JS runtime creates a new module before the old one is released, so the newest wins.
    OnCreate { [weak self] in
      ParakeetModel.ultra.setListener { [weak self] status in
        self?.sendEvent("onParakeetModel", status.record)
      }
      ParakeetModel.v2.setListener { [weak self] status in
        self?.sendEvent("onParakeetV2Model", status.record)
      }
      DictationCleanupModel.shared.setListener { [weak self] status in
        self?.sendEvent("onCleanupModel", status.record)
      }
    }

    Function("isAppleSpeechAvailable") {
      if #available(iOS 26, *) { return AppleSpeechEngine.isAvailable }
      return false
    }

    AsyncFunction("prepareAppleSpeech") { (locale: String) async throws -> String? in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      do {
        return try await AppleSpeechEngine.prepare(locale)
      } catch AppleSpeechEngine.Failure.unsupportedLocale {
        return nil
      }
    }

    AsyncFunction("transcribeWithAppleSpeech") { (uri: URL, locale: String) async throws -> String in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      return try await AppleSpeechEngine.transcribe(locale, file: uri)
    }

    AsyncFunction("decodeRecording") { (uri: URL) throws -> Data in
      try decodeRecording(uri)
    }

    // Parakeet Ultra: the on-device engine for the languages Parakeet V2 doesn't read.
    Function("getParakeetModel") { () -> [String: Any] in
      ParakeetModel.ultra.status.record
    }

    AsyncFunction("downloadParakeetModel") { () async throws -> Bool in
      // Turning on on-device dictation fetches the English cleanup model too.
      DictationCleanupModel.shared.downloadAutomatically()
      return try await ParakeetModel.ultra.download()
    }

    Function("cancelParakeetModelDownload") {
      ParakeetModel.ultra.cancelDownload()
    }

    AsyncFunction("deleteParakeetModel") { () async throws in
      try await ParakeetModel.ultra.delete()
    }

    AsyncFunction("prepareParakeet") { () async throws in
      try await ParakeetModel.ultra.prepare()
    }

    AsyncFunction("transcribeWithParakeet") { (uri: URL) async throws -> String in
      try await ParakeetModel.ultra.transcribe(try decodeRecording(uri))
    }

    // Parakeet V2: English, the model Hex's keyboard dictates with.
    Function("getParakeetV2Model") { () -> [String: Any] in
      ParakeetModel.v2.status.record
    }

    AsyncFunction("downloadParakeetV2Model") { () async throws -> Bool in
      // English dictation on this iPhone goes in cleaned up, so its cleanup model comes along.
      DictationCleanupModel.shared.downloadAutomatically()
      return try await ParakeetModel.v2.download()
    }

    Function("cancelParakeetV2ModelDownload") {
      ParakeetModel.v2.cancelDownload()
    }

    AsyncFunction("deleteParakeetV2Model") { () async throws in
      try await ParakeetModel.v2.delete()
    }

    Function("retryParakeetV2Model") {
      ParakeetModel.v2.retry()
    }

    AsyncFunction("prepareParakeetV2") { () async throws in
      try await ParakeetModel.v2.prepare()
    }

    AsyncFunction("transcribeWithParakeetV2") { (uri: URL) async throws -> String in
      try await ParakeetModel.v2.transcribe(try decodeRecording(uri))
    }

    // Native capture: where recordings go, and making one a crash cut short readable again.
    Constant("voiceCaptureDirectory") {
      VoiceCaptureFiles.directory.absoluteString
    }

    AsyncFunction("finalizeVoiceCapture") { (uri: URL) throws -> [String: Any] in
      guard VoiceCaptureFiles.owns(uri) else { throw CocoaError(.fileReadNoPermission) }
      let durationMs = try WavWriter.finalize(uri)
      return ["uri": uri.absoluteString, "durationMs": durationMs]
    }

    Class(VoiceCaptureRecorder.self) {
      Constructor { () -> VoiceCaptureRecorder in
        VoiceCaptureRecorder { [weak self] recording in
          // The recording's URI lets JS drop words a finished recording reports late.
          let uri = recording.absoluteString
          return LiveWords.listener { [weak self] words in
            self?.sendEvent(
              "onLiveWords", ["uri": uri, "settled": words.settled, "tentative": words.tentative])
          }
        }
      }

      Property("uri") { (recorder: VoiceCaptureRecorder) -> String? in
        recorder.uri
      }

      AsyncFunction("prepareToRecordAsync") { (recorder: VoiceCaptureRecorder) throws in
        try recorder.prepare()
      }

      Function("record") { (recorder: VoiceCaptureRecorder, options: CaptureOptions?) in
        recorder.record(seconds: options?.forDuration ?? 300)
      }

      AsyncFunction("stop") { (recorder: VoiceCaptureRecorder) in
        recorder.stop()
      }

      Function("getStatus") { (recorder: VoiceCaptureRecorder) -> [String: Any] in
        recorder.status()
      }

      Function("getAvailableInputs") { (_: VoiceCaptureRecorder) -> [[String: Any]] in
        VoiceCaptureRecorder.inputs()
      }

      AsyncFunction("setInput") { (_: VoiceCaptureRecorder, uid: String) throws in
        try VoiceCaptureRecorder.setInput(uid)
      }

      Function("cancelInputSelection") { (_: VoiceCaptureRecorder) in }
    }

    AsyncFunction("cleanupDictation") { (text: String, options: DictationCleanupOptions) async -> String in
      await DictationCleanupBridge.clean(text, options)
    }

    Function("prepareDictationCleanup") {
      DictationCleanupModel.shared.prepare()
    }

    Function("getCleanupModel") { () -> [String: Any] in
      DictationCleanupModel.shared.status.record
    }

    AsyncFunction("downloadCleanupModel") { () async throws -> Bool in
      try await DictationCleanupModel.shared.download()
    }

    Function("cancelCleanupModelDownload") {
      DictationCleanupModel.shared.cancelDownload()
    }

    AsyncFunction("deleteCleanupModel") { () async throws in
      try await DictationCleanupModel.shared.delete()
    }
  }
}

/// The options the dictation controller passes to `record`, as expo-audio takes them.
struct CaptureOptions: Record {
  @Field var forDuration: Double?
}

/// 16 kHz mono 16-bit PCM, capped just past the five-minute recording limit.
private func decodeRecording(_ uri: URL) throws -> Data {
  guard uri.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
  var opened: ExtAudioFileRef?
  try check(ExtAudioFileOpenURL(uri as CFURL, &opened))
  guard let file = opened else { throw CocoaError(.fileReadCorruptFile) }
  defer { ExtAudioFileDispose(file) }
  var format = AudioStreamBasicDescription(
    mSampleRate: 16_000, mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
    mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2,
    mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
  let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
  try check(ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, formatSize, &format))
  var pcm = Data()
  var chunk = [Int16](repeating: 0, count: 8192)
  try chunk.withUnsafeMutableBytes { bytes in
    while true {
      var frames = UInt32(bytes.count / 2)
      var buffers = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
        mNumberChannels: 1, mDataByteSize: UInt32(bytes.count), mData: bytes.baseAddress))
      try check(ExtAudioFileRead(file, &frames, &buffers))
      if frames == 0 { break }
      let count = Int(frames) * 2
      guard pcm.count + count <= 16_000 * 2 * 301 else { throw CocoaError(.fileReadTooLarge) }
      pcm.append(contentsOf: bytes.prefix(count))
    }
  }
  guard !pcm.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
  return pcm
}

private func check(_ status: OSStatus) throws {
  guard status == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
}
