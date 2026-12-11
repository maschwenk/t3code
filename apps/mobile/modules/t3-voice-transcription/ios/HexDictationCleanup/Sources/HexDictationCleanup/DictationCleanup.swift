import Foundation
#if canImport(NaturalLanguage)
import NaturalLanguage
#endif

/// One custom word: the spelling to write, and the spellings the speech model writes for it.
public struct DictationCustomWord: Equatable, Sendable {
    public var term: String
    public var aliases: [String]

    public init(term: String, aliases: [String] = []) {
        self.term = term
        self.aliases = aliases
    }
}

/// T3's dictation cleanup: Hex's `DictationPipeline` with the settings Hex ships on (Format
/// lists, Spoken punctuation, Numbers as digits, Clean up what I say, End with a period).
public enum DictationCleanup {
    /// `text` as T3 inserts it. `language` is BCP 47, or "auto" when the speech engine detected
    /// it; `tagger` is the English cleanup tagger (nil cleans with the rules alone).
    public static func clean(
        _ text: String,
        style: DictationStyle,
        language: String,
        vocabulary: [DictationCustomWord] = [],
        tagger: (@Sendable (String, [String]) async -> String?)? = nil
    ) async -> String {
        let resolved = resolvedLanguage(language, for: text)
        let pipeline = DictationPipeline(
            style: style,
            language: resolved,
            vocabulary: vocabulary.map(\.term),
            replacements: vocabulary.flatMap { word in
                word.aliases.map { DictationCorrection(heard: $0, meant: word.term) }
            },
            formatLists: true,
            spokenPunctuation: true,
            numbersAsDigits: true,
            cleanupTagger: true
        )
        let protectedTerms = DictationCorrections.recognitionHints(
            vocabulary: vocabulary.map(\.term),
            corrections: []
        )
        let stages = await pipeline.run(
            text,
            cleanupOverride: tagger.map { tagger in { @Sendable text in await tagger(text, protectedTerms) } }
        )
        return stages.formatted
    }

    /// The language to clean in: `language` itself, or for "auto" (and an empty one) the
    /// language Apple's recognizer finds in `text` when it is at least 60% sure, else the
    /// phone's first language, as Hex falls back to the dictation language the user chose.
    /// Short commands ("no", "fix the lint error") and code-heavy English fall under 60%.
    static func resolvedLanguage(
        _ language: String,
        for text: String,
        preferred: [String] = Locale.preferredLanguages
    ) -> String {
        let trimmed = language.trimmingCharacters(in: .whitespaces)
        guard trimmed.isEmpty || trimmed.lowercased() == "auto" else { return trimmed }
        #if canImport(NaturalLanguage)
        let recognizer = NLLanguageRecognizer()
        recognizer.processString(text)
        if let (detected, probability) = recognizer.languageHypotheses(withMaximum: 1).first,
           probability >= 0.6 {
            return detected.rawValue
        }
        #endif
        return preferred.first ?? "und"
    }
}

#if canImport(CryptoKit) && canImport(CoreML) && canImport(zlib)
public extension DictationCleanup {
    /// Cleans with the downloaded cleanup tagger when there is one; `asr` names the speech
    /// engine that wrote `text`, which the tagger was trained to tell apart. The first English
    /// dictation without the tagger starts its download, and goes in with the rules alone.
    static func clean(
        _ text: String,
        style: DictationStyle,
        language: String,
        vocabulary: [DictationCustomWord] = [],
        asr: CleanupV3Asr
    ) async -> String {
        await clean(text, style: style, language: language, vocabulary: vocabulary) { text, terms in
            DictationCleanupModel.shared.downloadAutomatically()
            return await CleanupV3Engine.shared.clean(text, asr: asr, style: style, protectedTerms: terms)
        }
    }
}
#endif
