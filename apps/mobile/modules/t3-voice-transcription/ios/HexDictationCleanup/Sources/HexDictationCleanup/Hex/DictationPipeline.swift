// Ported from Hex (MIT License, Copyright (c) 2026 Christopher Langton; see LICENSE.hex):
// https://github.com/anomalyco/hex/blob/5f009c91640a81c1442cc560d1c3a8433e5c8c58/ios/HEXShared/DictationPipeline.swift
// `SpeechLanguagePicker.isEnglish` is from
// https://github.com/anomalyco/hex/blob/5f009c91640a81c1442cc560d1c3a8433e5c8c58/ios/HEXShared/DictationLanguage.swift
// T3 runs the same steps in the same order, without Hex's Hinglish and Greeklish romanizers,
// Translate what I say, and Clean up with Apple Intelligence, which T3 does not have.

import Foundation

/// The steps between the speech model and the text T3 inserts.
///
/// In order: Word replacements (T3's custom-word aliases), learned fixes, custom vocabulary,
/// deterministic spoken symbols, counts, and Numbers as digits, Clean up what I say
/// (`SpokenCleanupRules` for Spanish/German/Norwegian, and the cleanup tagger via
/// `cleanupOverride` for English), the style (`TranscriptFormatter`, with Format lists'
/// `SpokenLists` and Spoken punctuation's `SpokenPunctuation` inside it), the spellings again,
/// Lowercase, then French spacing (`FrenchSpacing`, in every style but Verbatim).
nonisolated struct DictationPipeline: Sendable {
    var style: DictationStyle
    /// The dictation language (BCP 47).
    var language: String
    /// Custom vocabulary's terms.
    var vocabulary: [String] = []
    /// Learned dictation fixes; T3 has none, so only Hex's tests set them.
    var corrections: [DictationCorrection] = []
    /// Word replacements, before the learned fixes.
    var replacements: [DictationCorrection] = []
    var lowercase = false
    /// Format lists (`SpokenLists`), inside the style.
    var formatLists = false
    /// Spoken punctuation (`SpokenPunctuation`), inside the style.
    var spokenPunctuation = false
    /// Numbers as digits (`SpokenNumbers`), before cleanup tagging, in every style but Verbatim.
    var numbersAsDigits = false
    /// Clean up what I say.
    var cleanupTagger = true
    /// Off, no line ends with a full stop.
    var endsWithPeriod = true
    /// The iPhone's region locale (`Locale.current`), whose currency decides whether
    /// engine-written pound amounts ("£30") become words ("30 pounds").
    var locale: Locale = .current

    /// Word replacements' longest heard phrase, as Hex's Word replacements allow.
    static let maxReplacementWords = 8

    init(
        style: DictationStyle,
        language: String,
        vocabulary: [String] = [],
        corrections: [DictationCorrection] = [],
        replacements: [DictationCorrection] = [],
        lowercase: Bool = false,
        formatLists: Bool = false,
        spokenPunctuation: Bool = false,
        numbersAsDigits: Bool = false,
        cleanupTagger: Bool = true,
        endsWithPeriod: Bool = true,
        locale: Locale = .current
    ) {
        self.style = style
        self.language = language
        self.vocabulary = vocabulary
        self.corrections = corrections
        self.replacements = replacements
        self.lowercase = lowercase
        self.formatLists = formatLists
        self.spokenPunctuation = spokenPunctuation
        self.numbersAsDigits = numbersAsDigits
        self.cleanupTagger = cleanupTagger
        self.endsWithPeriod = endsWithPeriod
        self.locale = locale
    }

    /// Each step's text.
    struct Stages: Equatable, Sendable {
        /// What the speech model heard.
        var heard: String
        /// After Word replacements and learned fixes.
        var fixed: String
        /// After custom vocabulary.
        var spelled: String
        /// After Clean up what I say.
        var tagged: String
        var cleaned: String
        /// What T3 inserts.
        var formatted: String
    }

    /// `cleanupOverride` is the English cleanup tagger: given the text after the deterministic
    /// rules, it returns the tagged text, or nil to keep that text (no model, out of time).
    func run(
        _ spoken: String,
        cleanupOverride: (@Sendable (String) async -> String?)? = nil
    ) async -> Stages {
        let heard = spoken
        // A Word replacement wins over a learned fix with the same heard words.
        let replacedKeys = Set(replacements.map { DictationText.phraseKey($0.heard) })
        let replaced = DictationCorrections.apply(
            replacements,
            to: heard,
            maxWords: Self.maxReplacementWords
        )
        let fixed = DictationCorrections.apply(
            corrections.filter { !replacedKeys.contains(DictationText.phraseKey($0.heard)) },
            to: replaced
        )
        let spelled = SoundAlikeSpelling.apply(vocabulary, to: VocabularySpelling.apply(vocabulary, to: fixed), language: language)
        let protectedTerms = DictationCorrections.recognitionHints(vocabulary: vocabulary, corrections: corrections)
            + vocabulary.filter { $0.contains("£") }
            + corrections.map(\.meant).filter { $0.contains("£") }
            + replacements.map(\.meant)
        let tagged: String
        if style == .verbatim || spelled.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            tagged = spelled
        } else {
            let counted = SpokenCleanupRules.spokenCounts(
                in: SpokenCleanupRules.spokenSymbols(in: spelled, language: language),
                language: language
            )
            let deterministic = numbersAsDigits
                ? SpokenNumbers.digits(
                    in: counted,
                    language: language,
                    protectedTerms: protectedTerms,
                    locale: locale
                )
                : counted
            if !cleanupTagger {
                tagged = deterministic
            } else if !SpeechLanguagePicker.isEnglish(language) {
                tagged = SpokenCleanupRules.clean(deterministic, language: language)
            } else if let cleanupOverride, let overridden = await cleanupOverride(deterministic) {
                tagged = numbersAsDigits
                    ? SpokenNumbers.pounds(
                        in: overridden,
                        language: language,
                        protectedTerms: protectedTerms,
                        locale: locale
                    )
                    : overridden
            } else {
                tagged = deterministic
            }
        }
        return Stages(
            heard: heard,
            fixed: fixed,
            spelled: spelled,
            tagged: tagged,
            cleaned: tagged,
            formatted: format(tagged, language: language)
        )
    }

    /// `text` in the style, then the vocabulary's and learned fixes' spellings again (a style
    /// can lowercase a term or capitalize a sentence start: "iPhone" -> "IPhone"), then
    /// Lowercase, with Unicode's context-aware mapping, so a word-final Σ becomes ς ("ΟΔΟΣ" ->
    /// "οδος"), where Swift's `lowercased()` always gives σ, then, in French, the spaces before
    /// `? ! ; :` and inside `« »` that the styles take out (`FrenchSpacing`; Verbatim keeps the
    /// model's).
    func format(_ text: String, language: String?) -> String {
        let styled = TranscriptFormatter.format(
            text,
            style: style,
            language: language,
            lists: formatLists,
            punctuation: spokenPunctuation,
            endsWithPeriod: endsWithPeriod
        )
        let spelled = VocabularySpelling.apply(vocabulary + DictationCorrections.spellings(corrections), to: styled)
        let cased = lowercase ? spelled.lowercased(with: nil) : spelled
        return style == .verbatim ? cased : FrenchSpacing.apply(cased, language: language)
    }
}

/// Which languages the English-only steps run for.
nonisolated enum SpeechLanguagePicker {
    /// Whether a language identifier is English, for the English-only steps (the cleanup
    /// tagger). nil (unknown) counts as English, as before languages existed.
    static func isEnglish(_ identifier: String?) -> Bool {
        guard let identifier else { return true }
        return Locale(identifier: identifier).language.languageCode?.identifier == "en"
    }
}
