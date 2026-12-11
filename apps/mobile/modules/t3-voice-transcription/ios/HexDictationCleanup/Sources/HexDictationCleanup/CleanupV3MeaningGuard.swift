import Foundation

/// T3's guard on the cleanup tagger's deletions, run after Hex's own (`CleanupV3Safety`).
///
/// Hex's tagger also deletes false starts and self-corrections. On Max's dictations some of
/// those deletions changed what he said ("switch every, uh, every single app" became "every
/// single app", "over and over and over" became "and over", "T E G U S" lost its "U"). T3
/// lets a deletion stand only when the word is:
/// - a hesitation sound ("um", "uh");
/// - a filler the tagger marked: "like", "you know", or "I mean," (not where "like" means
///   "such as" or "about", or "you know" is a question or an object, as in "let you know");
/// - one copy of words said twice in a row ("the the", "we want to start we want to start").
///   Not when the words are spelled letters or numbers, "no", "not" or "never", a pattern such
///   as "over and over" or "file by file", or emphasis: "really, really", "please, please".
/// Every other word the tagger deleted is kept as heard.
nonisolated enum CleanupV3MeaningGuard {
    private static let hesitations: Set<String> = [
        "um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "hmm", "mm", "mhm",
    ]
    /// "things like X", "looks like", "I'd like": here "like" is a word, not a filler.
    private static let likeAfter: Set<String> = [
        "thing", "things", "stuff", "something", "anything", "everything", "nothing",
        "someone", "somebody", "anyone", "anybody", "everyone", "everybody",
        "look", "looks", "looked", "looking", "feel", "feels", "felt", "feeling",
        "seem", "seems", "seemed", "sound", "sounds", "sounded", "smell", "smells", "taste",
        "tastes", "act", "acts", "acted", "would", "i'd", "you'd", "we'd", "they'd", "he'd",
        "she'd", "i", "you", "we", "they", "do", "does", "did", "don't", "doesn't", "didn't",
        "just", "exactly", "more", "much", "kinda", "sorta",
    ]
    /// Words ending in "s" that are not plural nouns ("is like", "always like").
    private static let notPlural: Set<String> = [
        "this", "thus", "does", "was", "has", "is", "its", "his", "hers", "yours", "ours",
        "theirs", "always", "sometimes", "perhaps", "unless", "yes", "whereas", "plus",
        "across", "less", "us", "as", "besides", "towards", "afterwards", "regardless",
        "nevertheless", "guess", "says", "goes", "gets", "means", "thinks", "wants",
    ]
    /// "let you know", "do you know", "if you know": "you know" belongs to the sentence.
    private static let youKnowAfter: Set<String> = [
        "let", "lets", "do", "did", "does", "don't", "didn't", "doesn't", "if", "would", "will",
        "should", "could", "might", "may", "can", "can't", "won't", "as", "what", "how",
        "whether", "make", "makes", "made", "want", "wanted", "need", "needs", "to", "that",
        "who", "where", "when", "which",
    ]
    /// "you know that", "you know him": an object makes "you know" a verb.
    private static let youKnowBefore: Set<String> = [
        "that", "what", "how", "where", "why", "who", "when", "if", "whether", "about", "it",
        "him", "her", "them", "me", "us", "this", "those", "these",
    ]
    /// "over and over", "file by file", "side by side", "back to back", "year over year".
    private static let patternJoiners: Set<String> = [
        "and", "by", "after", "to", "or", "upon", "for", "in", "over", "on",
    ]
    /// Said twice on purpose: "really really good", "so so", "had had".
    private static let neverCollapsed: Set<String> = [
        "no", "not", "never", "very", "really", "so", "many", "much", "more", "please", "super",
        "way", "too", "far", "long", "again", "ever", "always", "bye", "ha", "haha", "blah",
        "yada", "tsk", "knock", "had", "now", "there", "well",
    ]
    /// Repeated with a comma, these are stutters ("my, my, my token"); other words are emphasis.
    private static let functionWords: Set<String> = [
        "a", "an", "the", "i", "me", "my", "we", "us", "our", "you", "your", "he", "him", "his",
        "she", "her", "it", "its", "they", "them", "their", "this", "that", "these", "those",
        "every", "all", "some", "any", "each", "and", "or", "but", "so", "if", "then", "than",
        "because", "as", "at", "by", "for", "from", "in", "into", "of", "on", "to", "with",
        "without", "about", "is", "are", "was", "were", "be", "been", "am", "do", "does", "did",
        "have", "has", "will", "would", "can", "could", "should", "may", "might", "must", "i'm",
        "it's", "that's", "there's", "we're", "you're", "they're", "i've", "we've", "you've",
        "they've", "i'll", "we'll", "you'll", "i'd", "we'd", "what", "which", "who", "how",
        "when", "where", "why", "here", "just", "like",
    ]
    private static let numberWords: Set<String> = [
        "zero", "oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
        "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
        "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty", "sixty", "seventy",
        "eighty", "ninety", "hundred", "thousand", "million", "billion", "trillion", "point",
        "half", "first", "second", "third",
    ]

    /// Turns back into kept words every deletion that is not a hesitation sound, a filler, or
    /// one copy of a repeat. Returns how many words it kept.
    @discardableResult
    static func enforce(words: [String], actions: inout [CleanupV3Action]) -> Int {
        guard words.count == actions.count, actions.contains(where: \.isDelete) else { return 0 }
        let keys = words.map(key)
        let line = Line(words: words, keys: keys, actions: actions, patterns: patternIndices(keys))
        var allowed = [Bool](repeating: false, count: words.count)
        markFillers(line, allowed: &allowed)

        var start = 0
        while start < actions.count {
            guard actions[start].isDelete else {
                start += 1
                continue
            }
            var end = start
            while end < actions.count && actions[end].isDelete {
                end += 1
            }
            markRepeats(run: start..<end, in: line, allowed: &allowed)
            start = end
        }

        var kept = 0
        for index in actions.indices where actions[index].isDelete && !allowed[index] {
            actions[index] = .keep
            kept += 1
        }
        return kept
    }

    /// Lowercase, without surrounding quotes, brackets and punctuation, with a straight apostrophe.
    static func key(_ word: String) -> String {
        CleanupV3ITN.norm(word).replacingOccurrences(of: "\u{2019}", with: "'")
    }

    /// The words of one line as heard, their keys, the tagger's actions, and the words that
    /// form "X and X" patterns.
    private struct Line {
        let words: [String]
        let keys: [String]
        let actions: [CleanupV3Action]
        let patterns: Set<Int>
    }

    private static func markFillers(_ line: Line, allowed: inout [Bool]) {
        let (words, keys, actions) = (line.words, line.keys, line.actions)
        for index in keys.indices where actions[index].isDelete {
            let key = keys[index]
            if key.isEmpty || hesitations.contains(key) {
                allowed[index] = true
            } else if key == "like" {
                allowed[index] = likeIsFiller(at: index, keys: keys)
            } else if key == "you", index + 1 < keys.count, keys[index + 1] == "know",
                      actions[index + 1].isDelete,
                      youKnowIsFiller(at: index, words: words, keys: keys) {
                allowed[index] = true
                allowed[index + 1] = true
            } else if key == "i", index + 1 < keys.count, keys[index + 1] == "mean",
                      actions[index + 1].isDelete, words[index + 1].hasSuffix(",") {
                allowed[index] = true
                allowed[index + 1] = true
            }
        }
    }

    private static func likeIsFiller(at index: Int, keys: [String]) -> Bool {
        if index + 1 < keys.count, isNumeric(keys[index + 1]) {
            return false
        }
        guard let previous = previousWord(before: index, keys: keys) else { return true }
        if likeAfter.contains(previous) {
            return false
        }
        let plural = previous.count >= 4 && previous.hasSuffix("s") && !previous.hasSuffix("'s")
            && !previous.hasSuffix("ss") && !notPlural.contains(previous)
        return !plural
    }

    private static func youKnowIsFiller(at index: Int, words: [String], keys: [String]) -> Bool {
        if let previous = previousWord(before: index, keys: keys), youKnowAfter.contains(previous) {
            return false
        }
        guard !words[index + 1].hasSuffix(","), index + 2 < keys.count else { return true }
        return !youKnowBefore.contains(keys[index + 2])
    }

    private static func previousWord(before index: Int, keys: [String]) -> String? {
        var cursor = index - 1
        while cursor >= 0 {
            if !keys[cursor].isEmpty && !hesitations.contains(keys[cursor]) {
                return keys[cursor]
            }
            cursor -= 1
        }
        return nil
    }

    /// Every word in "X and X", "X by X", ... ("over and over and over" marks all five).
    private static func patternIndices(_ keys: [String]) -> Set<Int> {
        var marked = Set<Int>()
        guard keys.count >= 3 else { return marked }
        for index in 1..<(keys.count - 1) where patternJoiners.contains(keys[index]) {
            let left = keys[index - 1]
            if !left.isEmpty, !hesitations.contains(left), left == keys[index + 1] {
                marked.formUnion([index - 1, index, index + 1])
            }
        }
        return marked
    }

    /// Marks the words of a deleted run that repeat the kept words right after it (the run is
    /// the first copy) or right before it (the run is the second copy), hesitations aside.
    /// Matches again after each match, so "my, my, my" loses both extra copies.
    private static func markRepeats(run: Range<Int>, in line: Line, allowed: inout [Bool]) {
        let following = wordsAround(from: run.upperBound, step: 1, keys: line.keys)
        let preceding = wordsAround(from: run.lowerBound - 1, step: -1, keys: line.keys)
        for unitFirst in [true, false] {
            let nearby = unitFirst ? following : preceding
            while true {
                let content = run.filter { !allowed[$0] }
                guard !content.isEmpty else { return }
                var matched: [Int]?
                for length in stride(from: content.count, through: 1, by: -1) {
                    let unit = Array(unitFirst ? content.suffix(length) : content.prefix(length))
                    guard let copy = copyIndices(of: unit, in: nearby, keys: line.keys, after: unitFirst) else {
                        continue
                    }
                    if isCollapsible(unit: unit, copy: copy, unitFirst: unitFirst, in: line) {
                        matched = unit
                    }
                    break
                }
                guard let matched else { break }
                matched.forEach { allowed[$0] = true }
            }
        }
    }

    /// Indices of the next (or previous) words, skipping hesitation sounds, nearest first.
    private static func wordsAround(from index: Int, step: Int, keys: [String]) -> [Int] {
        var found: [Int] = []
        var cursor = index
        while cursor >= 0 && cursor < keys.count && found.count < 12 {
            if !keys[cursor].isEmpty && !hesitations.contains(keys[cursor]) {
                found.append(cursor)
            }
            cursor += step
        }
        return found
    }

    /// The words `unit` repeats: the first words of `nearby` after it (their contractions may go
    /// on: "that" repeats the start of "that's"), or the last words before it (in order).
    private static func copyIndices(of unit: [Int], in nearby: [Int], keys: [String], after: Bool) -> [Int]? {
        let unitTokens = unit.flatMap { tokens(keys[$0]) }
        if after {
            var copyTokens: [String] = []
            var copy: [Int] = []
            for index in nearby where copyTokens.count < unitTokens.count {
                copyTokens += tokens(keys[index])
                copy.append(index)
            }
            guard copyTokens.count >= unitTokens.count,
                  Array(copyTokens.prefix(unitTokens.count)) == unitTokens else { return nil }
            return copy
        }
        guard nearby.count >= unit.count else { return nil }
        let copy = Array(nearby.prefix(unit.count).reversed())
        return copy.flatMap { tokens(keys[$0]) } == unitTokens ? copy : nil
    }

    private static func isCollapsible(unit: [Int], copy: [Int], unitFirst: Bool, in line: Line) -> Bool {
        guard copy.allSatisfy({ !line.actions[$0].isDelete }) else { return false }
        let unitKeys = unit.map { line.keys[$0] }
        if isSpelledOut(unit + copy, keys: line.keys)
            || unitKeys.contains(where: isNumeric)
            || (unit + copy).contains(where: line.patterns.contains) {
            return false
        }
        guard unit.count == 1, let only = unitKeys.first else { return true }
        if neverCollapsed.contains(only) {
            return false
        }
        // The first copy's comma: "really, really" is emphasis, "my, my" a stutter.
        let firstCopy = unitFirst ? unit[0] : copy[copy.count - 1]
        return !line.words[firstCopy].hasSuffix(",") || functionWords.contains(only)
    }

    /// Letters spelled one by one ("T E E S T"): single letters with another single letter
    /// next to them. "I I think" is a stutter, not spelling.
    private static func isSpelledOut(_ indices: [Int], keys: [String]) -> Bool {
        func isLetter(_ index: Int) -> Bool {
            index >= 0 && index < keys.count && keys[index].count == 1
                && keys[index].unicodeScalars.allSatisfy(\.properties.isAlphabetic)
        }
        guard let first = indices.min(), let last = indices.max(), indices.allSatisfy(isLetter) else {
            return false
        }
        return isLetter(first - 1) || isLetter(last + 1)
    }

    private static func tokens(_ key: String) -> [String] {
        guard let apostrophe = key.firstIndex(of: "'"), apostrophe != key.startIndex else { return [key] }
        return [String(key[..<apostrophe]), String(key[apostrophe...])]
    }

    static func isNumeric(_ key: String) -> Bool {
        numberWords.contains(key) || key.contains(where: \.isNumber)
    }
}

/// T3: a spoken range keeps both ends in words unless both ends get the same unit and scale.
/// Hex wrote "worth eight to ten thousand dollars" as "worth 8 to $10,000", which reads as
/// eight dollars, and "two or three gigs" as "two or 3 GB"; T3 leaves both as spoken.
/// "five to ten" still becomes "5 to 10".
nonisolated enum CleanupV3NumberRanges {
    private static let joiners: Set<String> = ["to", "through", "thru", "or", "and", "-", "\u{2013}"]
    private static let scales: Set<String> = ["hundred", "thousand", "million", "billion", "trillion"]
    private static let spanKinds: [CleanupV3SpanKind] = [.number, .email, .url, .code, .unit]

    /// The words of number spans that must stay as spoken.
    static func unformatted(words: [String], spans: [Int]) -> Set<Int> {
        let keys = words.map(CleanupV3MeaningGuard.key)
        let numbers = numberSpans(spans)
        var spanAt: [Int: Range<Int>] = [:]
        for range in numbers {
            range.forEach { spanAt[$0] = range }
        }
        var kept = Set<Int>()
        for range in numbers {
            // Both ends inside one span: "two or three gigs". Not "and", which joins the parts
            // of one number ("one hundred and five").
            for joiner in range.dropFirst().dropLast()
            where keys[joiner] != "and" && joiners.contains(keys[joiner])
                && CleanupV3MeaningGuard.isNumeric(keys[joiner - 1])
                && unit(of: keys[range.lowerBound..<joiner]) != unit(of: keys[(joiner + 1)..<range.upperBound]) {
                kept.formUnion(range)
            }
            // The first end before the span, in its own span or none: "eight to [ten thousand dollars]".
            let joiner = range.lowerBound - 1
            guard joiner >= 1, joiners.contains(keys[joiner]),
                  CleanupV3MeaningGuard.isNumeric(keys[joiner - 1]),
                  keys[joiner] != "and" || !scales.contains(keys[joiner - 1]) else { continue }
            let first = spanAt[joiner - 1] ?? (joiner - 1)..<joiner
            if unit(of: keys[first]) != unit(of: keys[range]) {
                kept.formUnion(range)
                if spanAt[joiner - 1] != nil {
                    kept.formUnion(first)
                }
            }
        }
        return kept
    }

    /// The word ranges the tagger marked as numbers or numbers with units.
    private static func numberSpans(_ spans: [Int]) -> [Range<Int>] {
        var found: [Range<Int>] = []
        var index = 0
        while index < spans.count {
            let label = spans[index]
            guard label % 2 == 1, (label - 1) / 2 < spanKinds.count else {
                index += 1
                continue
            }
            var end = index + 1
            while end < spans.count && spans[end] == label + 1 {
                end += 1
            }
            let kind = spanKinds[(label - 1) / 2]
            if kind == .number || kind == .unit {
                found.append(index..<end)
            }
            index = end
        }
        return found
    }

    /// What a number says besides its digits: "ten thousand dollars" -> {thousand, dollars},
    /// "$5" -> {$}, "eight" -> {}.
    private static func unit(of keys: ArraySlice<String>) -> Set<String> {
        var unit = Set<String>()
        for key in keys {
            if key.contains(where: \.isNumber) {
                key.filter { !$0.isNumber && $0 != "," && $0 != "." }.forEach { unit.insert(String($0)) }
            } else if (!CleanupV3MeaningGuard.isNumeric(key) || scales.contains(key)) && key != "and" && key != "a" {
                unit.insert(key)
            }
        }
        return unit
    }
}
