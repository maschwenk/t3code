// Ported from Hex (MIT License, Copyright (c) 2026 Christopher Langton; see LICENSE.hex):
// https://github.com/anomalyco/hex/blob/5f009c91640a81c1442cc560d1c3a8433e5c8c58/ios/HEXMobile/CleanupV3/CleanupV3ModelStore.swift
// T3 changes: split in two so this half (paths and the installed check) builds on Linux; the
// download, checksum, unpacking and Core ML compile are in CleanupV3ModelInstall.swift. Hex's
// automatic Wi-Fi download is gone: Settings → Voice downloads the model when asked.

import Foundation

/// Pinned schema-3 model artifact and the folder it is installed in
/// (`src/dictation/cleanup/model.rs`, `src/dictation/cleanup/v2/mod.rs`, `v2/runtime.rs`).
nonisolated enum CleanupV3ModelStore {
    struct Artifact: Equatable, Sendable {
        let tag: String
        let asset: String
        let bytes: Int64
        let sha256: String
        let root: String
        let name: String

        var downloadURL: URL {
            URL(string: "https://github.com/anomalyco/hex/releases/download/\(tag)/\(asset)")!
        }

        func partialURL(in modelsDir: URL) -> URL {
            modelsDir.appendingPathComponent("\(asset).partial", isDirectory: false)
        }
    }

    static let taggerV3MacOS = Artifact(
        tag: "model-cleanup-tagger-3",
        asset: "HexCleanupTagger-3-macos.zip",
        bytes: 30_444_561,
        sha256: "7fe0c6d2d0330ad0ed7ceaf82c518cef4c04b12b28dfd12490a7dca9cdc1f603",
        root: "cleanup-v3",
        name: "HexCleanupTagger-3-macos"
    )

    static let packageName = "CleanupTaggerV3.mlpackage"
    static let precompiledName = "CleanupTaggerV3.mlmodelc"
    static let tokenizerName = "tokenizer.json"
    static let runtimeName = "runtime.json"
    static let pinName = ".pin"

    enum StoreError: Error, Equatable, LocalizedError {
        case notInstalled
        case badStatus(Int)
        case sizeMismatch(got: Int64, expected: Int64)
        case checksumMismatch
        case invalidBundle
        case compileFailed(String)

        var errorDescription: String? {
            switch self {
            case .notInstalled:
                "the cleanup model is not installed"
            case .badStatus(let status):
                "cleanup model download failed with HTTP \(status)"
            case .sizeMismatch(let got, let expected):
                "downloaded \(got) bytes for the cleanup model, expected \(expected)"
            case .checksumMismatch:
                "checksum mismatch for the cleanup model"
            case .invalidBundle:
                "the cleanup model bundle is invalid"
            case .compileFailed(let message):
                "could not compile the cleanup model: \(message)"
            }
        }
    }

    static var modelsDirectory: URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return support.appendingPathComponent("models", isDirectory: true)
    }

    static var defaultDirectory: URL {
        modelsDirectory.appendingPathComponent(taggerV3MacOS.root, isDirectory: true)
    }

    static func prepareModelsDirectory(_ directory: URL = modelsDirectory) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var folder = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
    }

    static func pinMatches(in folder: URL, artifact: Artifact = taggerV3MacOS) -> Bool {
        guard let pin = try? String(contentsOf: folder.appendingPathComponent(pinName), encoding: .utf8) else {
            return false
        }
        return pin == artifact.sha256
    }

    /// Validates an installed schema-3 folder (`v2/mod.rs::is_installed`).
    static func isInstalled(
        in folder: URL = defaultDirectory,
        requirePin: Bool = true,
        artifact: Artifact = taggerV3MacOS
    ) -> Bool {
        let fm = FileManager.default
        guard isRegularFile(folder.appendingPathComponent(tokenizerName), fileManager: fm) else {
            return false
        }
        if requirePin && !pinMatches(in: folder, artifact: artifact) {
            return false
        }
        guard let runtimeData = try? Data(contentsOf: folder.appendingPathComponent(runtimeName)),
              (try? CleanupV3Config.parse(runtimeData)) != nil else {
            return false
        }
        return isDirectory(folder.appendingPathComponent(packageName), fileManager: fm)
            || isDirectory(folder.appendingPathComponent(precompiledName), fileManager: fm)
    }

    static func fileSize(of url: URL) -> Int64? {
        (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value
    }

    static func isDirectory(_ url: URL, fileManager: FileManager) -> Bool {
        var isDir: ObjCBool = false
        return fileManager.fileExists(atPath: url.path, isDirectory: &isDir) && isDir.boolValue
    }

    static func isRegularFile(_ url: URL, fileManager: FileManager) -> Bool {
        var isDir: ObjCBool = false
        return fileManager.fileExists(atPath: url.path, isDirectory: &isDir) && !isDir.boolValue
    }
}
