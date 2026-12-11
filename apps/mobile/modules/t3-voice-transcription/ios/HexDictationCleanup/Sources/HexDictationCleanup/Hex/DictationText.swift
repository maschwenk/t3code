// Ported from Hex (MIT License, Copyright (c) 2026 Christopher Langton; see LICENSE.hex):
// https://github.com/anomalyco/hex/blob/5f009c91640a81c1442cc560d1c3a8433e5c8c58/ios/HEXShared/DictationEditInference.swift
// Only the word splitting Word replacements use.

import Foundation

nonisolated struct DictationWord: Equatable, Sendable {
    let text: String
    let range: Range<String.Index>
}

nonisolated enum DictationText {
    static func words(in text: String) -> [DictationWord] {
        var result: [DictationWord] = []
        var start: String.Index?
        var index = text.startIndex
        while index < text.endIndex {
            let character = text[index]
            let next = text.index(after: index)
            let isWordCharacter = character.isLetter || character.isNumber
                || (isApostrophe(character) && start != nil && next < text.endIndex && text[next].isLetter)
            if isWordCharacter {
                if start == nil { start = index }
            } else if let wordStart = start {
                result.append(DictationWord(text: String(text[wordStart..<index]), range: wordStart..<index))
                start = nil
            }
            index = next
        }
        if let wordStart = start {
            result.append(DictationWord(text: String(text[wordStart...]), range: wordStart..<text.endIndex))
        }
        return result
    }

    static func isApostrophe(_ character: Character) -> Bool {
        character == "'" || character == "’"
    }

    /// How two words compare: lowercased, with curly apostrophes made straight.
    static func key(_ word: String) -> String {
        word.lowercased().replacingOccurrences(of: "’", with: "'")
    }

    /// A phrase's word keys joined by single spaces.
    static func phraseKey(_ phrase: String) -> String {
        words(in: phrase).map { key($0.text) }.joined(separator: " ")
    }
}
