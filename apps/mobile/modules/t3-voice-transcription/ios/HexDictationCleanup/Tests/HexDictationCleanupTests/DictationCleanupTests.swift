import XCTest
@testable import HexDictationCleanup

/// T3's entry point and T3's guards on the cleanup tagger's edits.
final class DictationCleanupTests: XCTestCase {
    // MARK: Entry point

    func testAutoLanguageFallsBackToThePhonesFirstLanguageWhenTheRecognizerIsUnsure() {
        // Apple's recognizer is under 60% sure of "no", so the phone's language decides.
        XCTAssertEqual(DictationCleanup.resolvedLanguage("auto", for: "no", preferred: ["de-DE", "en-US"]), "de-DE")
        XCTAssertEqual(DictationCleanup.resolvedLanguage("en-GB", for: "hola amigos", preferred: ["de"]), "en-GB")
        XCTAssertEqual(DictationCleanup.resolvedLanguage(" ", for: "", preferred: []), "und")
    }

    func testCleansInTheChosenStyleWithCustomWords() async {
        let words = [DictationCustomWord(term: "TSRS", aliases: ["ts rs"])]
        let polished = await DictationCleanup.clean(
            "i want to move every app to ts rs", style: .polished, language: "en", vocabulary: words
        )
        XCTAssertEqual(polished, "I want to move every app to TSRS.")
        let casual = await DictationCleanup.clean("Sounds good, see you then.", style: .casual, language: "en")
        XCTAssertEqual(casual, "sounds good, see you then")
    }

    func testRunsTheTaggerOnEnglishOnlyWithTheCustomWordsProtected() async {
        let calls = TaggerCalls()
        let words = [DictationCustomWord(term: "TSRS")]
        let english = await DictationCleanup.clean("so we ship it", style: .polished, language: "en-US", vocabulary: words) { text, terms in
            await calls.record(text, terms)
            return "We ship it."
        }
        XCTAssertEqual(english, "We ship it.")
        let german = await DictationCleanup.clean("also wir liefern es", style: .polished, language: "de-DE", vocabulary: words) { text, terms in
            await calls.record(text, terms)
            return "WRONG"
        }
        XCTAssertNotEqual(german, "WRONG")
        let recorded = await calls.all
        XCTAssertEqual(recorded.count, 1)
        XCTAssertEqual(recorded.first?.terms, ["TSRS"])
    }

    #if canImport(CryptoKit) && canImport(CoreML) && canImport(zlib)
    func testADeletedModelIsNotDownloadedAgainByItself() async throws {
        let model = DictationCleanupModel.shared
        defer { UserDefaults.standard.removeObject(forKey: DictationCleanupModel.declinedKey) }
        try await model.delete()
        model.downloadAutomatically()
        XCTAssertEqual(model.status, .missing, "only the person's Download tap fetches it again")
    }
    #endif

    // MARK: Which deletions stand

    func testHesitationsFillersAndStuttersAreStillRemoved() {
        assertGuard(
            "so um we we should , like , ship it you know ,",
            deleting: ["um", "we#1", "like", "you", "know"],
            keeps: "so we should , , ship it ,"
        )
        assertGuard("my, my, my token use", deleting: ["my,#0", "my,#1"], keeps: "my token use")
        assertGuard("that that's fine", deleting: ["that"], keeps: "that's fine")
        assertGuard("I I think so", deleting: ["I#0"], keeps: "I think so")
    }

    func testASelfCorrectionKeepsEveryWordButTheFillerAndTheRepeat() {
        // Hex wrote "we should every service": it dropped "move" with the stutter.
        assertGuard(
            "we should move every, uh, every service",
            deleting: ["move", "every,", "uh,"],
            keeps: "we should move every service"
        )
        assertGuard(
            "it would mean, well, never mind",
            deleting: ["mean,", "well,", "never"],
            keeps: "it would mean, well, never mind"
        )
        assertGuard(
            "use the queue, sorry, the cache",
            deleting: ["the#0", "queue,", "sorry,"],
            keeps: "use the queue, sorry, the cache"
        )
    }

    func testPatternsSpelledLettersNumbersAndEmphasisAreNotRepeats() {
        assertGuard("it said over and over and over", deleting: ["over#0", "and#0", "over#1"], keeps: "it said over and over and over")
        assertGuard("go step by step or page by page", deleting: ["by#0", "step#1"], keeps: "go step by step or page by page")
        assertGuard("spell it T E E S T", deleting: ["E#0"], keeps: "spell it T E E S T")
        assertGuard("spell it T E G U S", deleting: ["U"], keeps: "spell it T E G U S")
        assertGuard("about five five people", deleting: ["five#0"], keeps: "about five five people")
        assertGuard("it got really, really fast", deleting: ["really,"], keeps: "it got really, really fast")
        assertGuard("moving incredibly, incredibly fast", deleting: ["incredibly"], keeps: "moving incredibly, incredibly fast")
        assertGuard("no no wait", deleting: ["no#0"], keeps: "no no wait")
        assertGuard("that's that", deleting: ["that's"], keeps: "that's that")
    }

    func testLikeAndYouKnowStayWhereTheyAreWords() {
        assertGuard("we need things like retries", deleting: ["like"], keeps: "we need things like retries")
        assertGuard("try settings like the heap limit", deleting: ["like"], keeps: "try settings like the heap limit")
        assertGuard("it saved like two gigs", deleting: ["like"], keeps: "it saved like two gigs")
        assertGuard("it was like really slow", deleting: ["like"], keeps: "it was really slow")
        assertGuard("I'll let you know tomorrow", deleting: ["you", "know"], keeps: "I'll let you know tomorrow")
        assertGuard("do you know that it broke", deleting: ["you", "know"], keeps: "do you know that it broke")
        assertGuard("it is, you know, fine", deleting: ["you", "know,"], keeps: "it is, fine")
    }

    // MARK: Numbers and code

    func testARangeStaysInWordsWhenOnlyOneEndHasAUnit() {
        // O, B_NUMBER, O, B_UNIT, I_UNIT, I_UNIT
        let words = ["about", "eight", "to", "ten", "thousand", "dollars"]
        XCTAssertEqual(CleanupV3NumberRanges.unformatted(words: words, spans: [0, 1, 0, 9, 10, 10]), [1, 3, 4, 5])
        XCTAssertEqual(CleanupV3NumberRanges.unformatted(words: ["two", "to", "three", "million"], spans: [1, 0, 1, 2]), [0, 2, 3])
        XCTAssertEqual(CleanupV3NumberRanges.unformatted(words: ["five", "to", "ten"], spans: [1, 0, 1]), [])
        XCTAssertEqual(
            CleanupV3NumberRanges.unformatted(words: ["five", "dollars", "to", "ten", "dollars"], spans: [9, 10, 0, 9, 10]),
            []
        )
        // The whole range in one span, and a first end the tagger did not mark.
        let gigs = ["two", "or", "three", "gigs"]
        XCTAssertEqual(CleanupV3NumberRanges.unformatted(words: gigs, spans: [9, 10, 10, 10]), [0, 1, 2, 3])
        XCTAssertEqual(CleanupV3NumberRanges.unformatted(words: gigs, spans: [0, 0, 9, 10]), [2, 3])
        // "and" inside one number is not a range.
        XCTAssertEqual(
            CleanupV3NumberRanges.unformatted(words: ["one", "hundred", "and", "five"], spans: [1, 2, 2, 2]),
            []
        )
    }

    func testDollarsWithUnnamedCentsStayAsSaid() {
        // Hex wrote "$1 and 35"; with "cents" said, the amount still becomes digits.
        XCTAssertEqual(
            SpokenNumbers.digits(in: "It costs one dollar and thirty five a month.", language: "en-US"),
            "It costs one dollar and thirty five a month."
        )
        XCTAssertEqual(
            SpokenNumbers.digits(in: "The bill came to fifteen dollars and forty cents.", language: "en-US"),
            "The bill came to $15.40."
        )
    }

    func testPlainWordsAreNotJoinedIntoACodeName() {
        XCTAssertNil(CleanupV3ITN.code(["npx", "tsc"]))
        XCTAssertNil(CleanupV3ITN.code(["use", "state"]))
        XCTAssertEqual(CleanupV3ITN.code(["package", "dot", "json"]), "package.json")
    }

    // MARK: Helpers

    /// `deleting` names words of `text` the tagger deleted ("word#n" for the n-th of several);
    /// `keeps` is the text left once T3's guard has run.
    private func assertGuard(
        _ text: String,
        deleting: [String],
        keeps expected: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let words = text.split(separator: " ").map(String.init)
        var actions = [CleanupV3Action](repeating: .keep, count: words.count)
        for name in deleting {
            let parts = name.split(separator: "#")
            let occurrence = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
            let matches = words.indices.filter { words[$0] == String(parts[0]) }
            guard occurrence < matches.count else {
                return XCTFail("no \(name) in \(text)", file: file, line: line)
            }
            actions[matches[occurrence]] = .deleteCorrection
        }
        CleanupV3MeaningGuard.enforce(words: words, actions: &actions)
        let kept = zip(words, actions).filter { !$0.1.isDelete }.map(\.0).joined(separator: " ")
        XCTAssertEqual(kept, expected, text, file: file, line: line)
    }
}

private actor TaggerCalls {
    private(set) var all: [(text: String, terms: [String])] = []

    func record(_ text: String, _ terms: [String]) {
        all.append((text, terms))
    }
}
