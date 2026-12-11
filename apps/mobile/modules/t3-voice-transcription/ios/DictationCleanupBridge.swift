import ExpoModulesCore
import HexDictationCleanup

struct DictationCleanupWord: Record {
  @Field var term: String = ""
  @Field var aliases: [String] = []
}

struct DictationCleanupOptions: Record {
  /// "polished", "casual", "notes" or "verbatim".
  @Field var style: String = "polished"
  /// BCP 47, or "auto" when the speech engine detected the language itself.
  @Field var language: String = "auto"
  @Field var vocabulary: [DictationCleanupWord] = []
  /// The speech engine that wrote the text: "parakeet", "apple", or anything else.
  @Field var engine: String = "other"
}

enum DictationCleanupBridge {
  static func clean(_ text: String, _ options: DictationCleanupOptions) async -> String {
    await DictationCleanup.clean(
      text,
      style: DictationStyle(rawValue: options.style) ?? .polished,
      language: options.language,
      vocabulary: options.vocabulary.map { DictationCustomWord(term: $0.term, aliases: $0.aliases) },
      asr: CleanupV3Asr(rawValue: options.engine) ?? .qwen3
    )
  }
}

extension DictationCleanupModelStatus {
  var record: [String: Any] {
    switch self {
    case .missing: return ["state": "missing"]
    case .ready: return ["state": "ready"]
    case .downloading(let progress, let compiling):
      return [
        "state": "downloading",
        "progress": progress,
        "phase": compiling ? "compiling" : "downloading",
      ]
    }
  }
}
