// Ported from Hex (MIT License, Copyright (c) 2026 Christopher Langton; see LICENSE.hex):
// https://github.com/anomalyco/hex/blob/5f009c91640a81c1442cc560d1c3a8433e5c8c58/ios/HEXMobile/CleanupV3/CleanupV3Engine.swift
// T3 changes: the speech engine is passed as `CleanupV3Asr`; the model is never downloaded from
// here (Settings → Voice downloads it); Core ML and UIKit are optional so the pure pipeline
// builds and tests on Linux.

#if canImport(CoreML)
import CoreML
#endif
import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Per-dictation deadline calculation (`src/dictation/cleanup/v2/budget.rs`).
nonisolated enum CleanupV3Budget: Equatable, Sendable {
    case warm(TimeInterval)
    case loading

    static let warmFirstWindow: TimeInterval = 0.350
    static let perAdditionalWindow: TimeInterval = 0.250
    static let loadingCap: TimeInterval = 1.000
    static let wordsPerWindow = 300

    static func forText(_ text: String, loaded: Bool) -> CleanupV3Budget {
        guard loaded else { return .loading }
        let windows = text
            .split(separator: "\n", omittingEmptySubsequences: false)
            .reduce(0) { acc, line in
                let wordCount = line.split(whereSeparator: \.isWhitespace).count
                let lineWindows = wordCount == 0 ? 0 : ((wordCount + wordsPerWindow - 1) / wordsPerWindow)
                return acc + lineWindows
            }
        let extra = Double(max(0, windows - 1)) * perAdditionalWindow
        return .warm(min(loadingCap, warmFirstWindow + extra))
    }

    var duration: TimeInterval {
        switch self {
        case .warm(let seconds): seconds
        case .loading: Self.loadingCap
        }
    }
}

/// Protocol seam for Cleanup Tagger v3.1; production uses `CleanupV3Engine.shared`,
/// and unit tests inject deterministic scorers or spies.
nonisolated protocol CleanupV3Cleaning: Sendable {
    func prepare()
    func unload()
    func clean(
        _ text: String,
        asr: CleanupV3Asr,
        style: DictationStyle,
        protectedTerms: [String]
    ) async -> String?
}

/// On-device schema-3 `CleanupTaggerV3.1` engine (`src/dictation/cleanup/v2/v3/`).
///
/// Loads `CleanupTaggerV3.mlpackage` from `Application Support/models/cleanup-v3/` (once
/// Settings → Voice downloaded it) on `.cpuOnly`, warms on a dedicated serial queue, unloads on
/// memory warnings, and fails open within its time budget while preserving every newline and
/// paragraph break.
nonisolated final class CleanupV3Engine: CleanupV3Cleaning, @unchecked Sendable {
    static let shared = CleanupV3Engine()

    private static let warmUpLine =
        "Um, so I was going to send the notes at two thirty, actually let's meet tomorrow."

    enum EngineError: Error, Equatable, LocalizedError {
        case emptyInput
        case deadlineExpired
        case badOutputShape(String)
        case missingAtomScores

        var errorDescription: String? {
            switch self {
            case .emptyInput:
                "the cleanup v3 model was given no words"
            case .deadlineExpired:
                "cleanup deadline expired"
            case .badOutputShape(let name):
                "the cleanup v3 model's \(name) has the wrong shape"
            case .missingAtomScores:
                "cleanup v3 missing atom scores"
            }
        }
    }

    typealias LineScorer = @Sendable (
        _ words: [String],
        _ asr: CleanupV3Asr,
        _ casual: Bool
    ) throws -> ([CleanupV3Logits], CleanupV3Config)

    private struct Loaded {
        let runWindow: ([Int32]) throws -> [[Float]]
        let tokenizer: BpeTokenizer
        let config: CleanupV3Config
    }

    private let queue = DispatchQueue(label: "t3.dictation-cleanup.tagger-v3", qos: .userInitiated)
    private let directory: URL
    private let usesDefaultDirectory: Bool
    private let injectedScorer: LineScorer?
    private let defaultBudgetOverride: TimeInterval?
    private var loaded: Loaded?
    private var memoryWarningObserver: NSObjectProtocol?

    init(
        directory: URL = CleanupV3ModelStore.defaultDirectory,
        usesDefaultDirectory: Bool = true,
        observeMemoryWarnings: Bool = true
    ) {
        self.directory = directory
        self.usesDefaultDirectory = usesDefaultDirectory
        self.injectedScorer = nil
        self.defaultBudgetOverride = nil
        #if canImport(UIKit)
        if observeMemoryWarnings {
            memoryWarningObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.didReceiveMemoryWarningNotification,
                object: nil,
                queue: nil
            ) { [weak self] _ in
                self?.unload()
            }
        }
        #endif
    }

    /// Deterministic test initializer that exercises multi-line splitting, atomization,
    /// Span-CRF decoding, permanent safety, and post-processing without Core ML weights on disk.
    init(scorer: @escaping LineScorer, budget: TimeInterval? = nil) {
        self.directory = CleanupV3ModelStore.defaultDirectory
        self.usesDefaultDirectory = false
        self.injectedScorer = scorer
        self.defaultBudgetOverride = budget
    }

    deinit {
        if let memoryWarningObserver {
            NotificationCenter.default.removeObserver(memoryWarningObserver)
        }
    }

    var isInstalled: Bool {
        if injectedScorer != nil { return true }
        return CleanupV3ModelStore.isInstalled(in: directory, requirePin: usesDefaultDirectory)
    }

    var isLoaded: Bool {
        queue.sync { loaded != nil }
    }

    /// Loads and warms the installed model in the background; does nothing without one.
    func prepare() {
        guard injectedScorer == nil, isInstalled else { return }
        queue.async {
            _ = try? self.loadedOnQueue()
        }
    }

    func unload() {
        queue.async {
            self.loaded = nil
        }
    }

    func clean(
        _ text: String,
        asr: CleanupV3Asr = .qwen3,
        style: DictationStyle = .polished,
        protectedTerms: [String] = []
    ) async -> String? {
        let budget = defaultBudgetOverride
            ?? CleanupV3Budget.forText(text, loaded: isLoaded).duration
        return await clean(
            text,
            asr: asr,
            style: style,
            protectedTerms: protectedTerms,
            within: budget
        )
    }

    func clean(
        _ text: String,
        asr: CleanupV3Asr = .qwen3,
        style: DictationStyle = .polished,
        protectedTerms: [String] = [],
        within budget: TimeInterval
    ) async -> String? {
        guard !Task.isCancelled, isInstalled else { return nil }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return text
        }

        let casual = style == .casual
        let nanos = Int64(max(1, (budget * 1_000_000_000).rounded()))
        let deadline = ContinuousClock.now.advanced(by: .nanoseconds(nanos))
        let gate = OnceGate()

        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
                let work = Task.detached(priority: .userInitiated) { [self] in
                    let cleaned: String? = self.queue.sync {
                        guard ContinuousClock.now < deadline, !Task.isCancelled else { return nil }
                        return try? self.cleanOnQueue(
                            text,
                            asr: asr,
                            casual: casual,
                            protectedTerms: protectedTerms,
                            deadline: deadline
                        )
                    }
                    if gate.claim() {
                        continuation.resume(returning: cleaned)
                    }
                }
                let timeout = Task.detached(priority: .userInitiated) {
                    try? await Task.sleep(for: .nanoseconds(nanos))
                    if gate.claim() {
                        work.cancel()
                        continuation.resume(returning: nil)
                    }
                }
                gate.attach(work: work, timeout: timeout) {
                    continuation.resume(returning: nil)
                }
            }
        } onCancel: {
            gate.cancel()
        }
    }

    /// Overlapping whole-word BPE window scoring with central-emission stitching (`v3/runtime.rs::score`).
    static func scoreWords(
        _ words: [String],
        tokenizer: BpeTokenizer,
        config: CleanupV3Config,
        asr: CleanupV3Asr,
        casual: Bool,
        deadline: ContinuousClock.Instant? = nil,
        runWindow: ([Int32]) throws -> [[Float]]
    ) throws -> [CleanupV3Logits] {
        guard !words.isEmpty else { return [] }
        let prefix: [Int32]
        if config.prefixTokens {
            prefix = [
                try tokenizer.prefixID("<asr:\(asr.name)>"),
                try tokenizer.prefixID(casual ? "<style:casual>" : "<style:prose>"),
            ]
        } else {
            prefix = []
        }
        let maxTokens = min(512, config.maxSeqLen)
        var logits = [CleanupV3Logits](repeating: CleanupV3Logits(), count: words.count)
        var margins = [Int](repeating: 0, count: words.count)

        for window in tokenizer.overlapping(words: words, maxTokens: maxTokens, prefix: prefix, overlap: 16) {
            if let deadline, ContinuousClock.now >= deadline {
                throw EngineError.deadlineExpired
            }
            let heads = try runWindow(window.inputIDs)
            if let deadline, ContinuousClock.now >= deadline {
                throw EngineError.deadlineExpired
            }
            let tokenLogits = try CleanupV3Logits.fromHeads(heads, count: window.inputIDs.count)
            let windowCount = window.firstTokenPositions.count
            for (local, at) in window.firstTokenPositions.enumerated() {
                let wordIndex = window.wordRange.lowerBound + local
                let margin = min(local, windowCount - 1 - local) + 1
                if margin > margins[wordIndex] {
                    logits[wordIndex] = tokenLogits[at]
                    margins[wordIndex] = margin
                }
            }
        }

        if margins.contains(0) {
            throw EngineError.missingAtomScores
        }
        return logits
    }

    // MARK: Queue-Isolated Pipeline

    private func cleanOnQueue(
        _ text: String,
        asr: CleanupV3Asr,
        casual: Bool,
        protectedTerms: [String],
        deadline: ContinuousClock.Instant
    ) throws -> String {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let hasWords = lines.contains { line in
            line.unicodeScalars.contains { !$0.properties.isWhitespace }
        }
        guard hasWords else { return text }

        let protected = CleanupV3ProtectedTerms(protectedTerms)
        let compounds = CleanupV3Post.CompoundVocabulary(terms: protectedTerms)

        var cleanedLines: [String] = []
        cleanedLines.reserveCapacity(lines.count)
        for line in lines {
            let atoms = CleanupV3Atoms(line)
            if atoms.items.isEmpty {
                cleanedLines.append(line)
                continue
            }
            let modelWords = atoms.modelWords()
            let (logits, config) = try scoreLineOnQueue(
                words: modelWords,
                asr: asr,
                casual: casual,
                deadline: deadline
            )
            let (rendered, _, _) = try CleanupV3Decoder.decode(
                atoms: atoms,
                logits: logits,
                config: config,
                asr: asr,
                protectedTerms: protected
            )
            cleanedLines.append(compounds.join(rendered))
        }

        let joined = cleanedLines.joined(separator: "\n")
        return CleanupV3Post.finish(joined)
    }

    private func scoreLineOnQueue(
        words: [String],
        asr: CleanupV3Asr,
        casual: Bool,
        deadline: ContinuousClock.Instant
    ) throws -> ([CleanupV3Logits], CleanupV3Config) {
        if let injectedScorer {
            return try injectedScorer(words, asr, casual)
        }
        let state = try loadedOnQueue()
        let logits = try Self.scoreWords(
            words,
            tokenizer: state.tokenizer,
            config: state.config,
            asr: asr,
            casual: casual,
            deadline: deadline,
            runWindow: state.runWindow
        )
        return (logits, state.config)
    }

    private func loadedOnQueue() throws -> Loaded {
        if let loaded { return loaded }

        let runtimeData = try Data(contentsOf: directory.appendingPathComponent(CleanupV3ModelStore.runtimeName))
        let config = try CleanupV3Config.parse(runtimeData)
        let tokenizerData = try Data(contentsOf: directory.appendingPathComponent(CleanupV3ModelStore.tokenizerName))
        let tokenizer = try BpeTokenizer.fromJSON(tokenizerData)

        if config.prefixTokens {
            for token in CleanupV3Config.requiredPrefixTokens {
                _ = try tokenizer.prefixID(token)
            }
        }

        #if canImport(CoreML)
        let compiledURL = try CleanupV3ModelStore.resolveCompiledModelURL(in: directory)
        let configuration = MLModelConfiguration()
        // Weight-only INT8 ModernBERT/GeGLU gives only 44% fixture agreement on
        // GPU/ANE versus 100% on CPU_ONLY. This is a correctness lock, not a preference.
        configuration.computeUnits = .cpuOnly

        let model: MLModel
        do {
            model = try MLModel(contentsOf: compiledURL, configuration: configuration)
        } catch {
            if compiledURL.lastPathComponent.hasPrefix("CleanupTaggerV3.") {
                try? FileManager.default.removeItem(at: compiledURL)
            }
            throw error
        }
        let runWindow: ([Int32]) throws -> [[Float]] = { ids in
            try Self.runCoreML(model: model, inputIDs: ids)
        }
        #else
        let runWindow: ([Int32]) throws -> [[Float]] = { _ in
            throw CleanupV3ModelStore.StoreError.notInstalled
        }
        #endif

        let warmWords = CleanupV3Atoms(Self.warmUpLine).modelWords()
        _ = try Self.scoreWords(
            warmWords,
            tokenizer: tokenizer,
            config: config,
            asr: .qwen3,
            casual: false,
            runWindow: runWindow
        )

        let state = Loaded(runWindow: runWindow, tokenizer: tokenizer, config: config)
        loaded = state
        return state
    }

    #if canImport(CoreML)
    private static func runCoreML(model: MLModel, inputIDs: [Int32]) throws -> [[Float]] {
        let count = inputIDs.count
        guard count > 0 else { throw EngineError.emptyInput }

        let ids = try MLMultiArray(shape: [1, NSNumber(value: count)], dataType: .int32)
        let mask = try MLMultiArray(shape: [1, NSNumber(value: count)], dataType: .int32)
        ids.withUnsafeMutableBufferPointer(ofType: Int32.self) { buffer, strides in
            let step = strides[1]
            for position in 0..<count {
                buffer[position * step] = inputIDs[position]
            }
        }
        mask.withUnsafeMutableBufferPointer(ofType: Int32.self) { buffer, strides in
            let step = strides[1]
            for position in 0..<count {
                buffer[position * step] = 1
            }
        }

        let input = try MLDictionaryFeatureProvider(dictionary: [
            "input_ids": MLFeatureValue(multiArray: ids),
            "attention_mask": MLFeatureValue(multiArray: mask),
        ])
        let output = try model.prediction(from: input)

        return try zip(CleanupV3Config.outputs, CleanupV3Config.widths).map { name, width in
            try readHeadFlat(output, name: name, length: count, classes: width)
        }
    }

    private static func readHeadFlat(
        _ output: MLFeatureProvider,
        name: String,
        length: Int,
        classes: Int
    ) throws -> [Float] {
        guard let scores = output.featureValue(for: name)?.multiArrayValue,
              scores.shape.count == 3,
              scores.shape[0].intValue == 1,
              scores.shape[1].intValue == length,
              scores.shape[2].intValue == classes else {
            throw EngineError.badOutputShape(name)
        }
        let rowStride = scores.strides[1].intValue
        let classStride = scores.strides[2].intValue
        var flat = [Float](repeating: 0, count: length * classes)
        if scores.dataType == .float32 {
            scores.withUnsafeBufferPointer(ofType: Float.self) { buffer in
                for row in 0..<length {
                    let dstBase = row * classes
                    let srcBase = row * rowStride
                    for col in 0..<classes {
                        flat[dstBase + col] = buffer[srcBase + col * classStride]
                    }
                }
            }
        } else {
            for row in 0..<length {
                let dstBase = row * classes
                for col in 0..<classes {
                    flat[dstBase + col] = scores[[0, NSNumber(value: row), NSNumber(value: col)]].floatValue
                }
            }
        }
        return flat
    }
    #endif
}
