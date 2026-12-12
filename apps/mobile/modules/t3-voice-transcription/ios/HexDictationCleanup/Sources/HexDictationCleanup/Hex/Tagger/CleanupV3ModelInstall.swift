// Ported from Hex (MIT License, Copyright (c) 2026 Christopher Langton; see LICENSE.hex):
// https://github.com/anomalyco/hex/blob/5f009c91640a81c1442cc560d1c3a8433e5c8c58/ios/HEXMobile/CleanupV3/CleanupV3ModelStore.swift
// The Apple-only half of the model store: download with resume, size and SHA-256 check, safe
// unpacking, and the Core ML compile. T3 adds download progress.

#if canImport(CryptoKit) && canImport(CoreML) && canImport(zlib)
import CoreML
import CryptoKit
import Foundation

extension CleanupV3ModelStore {
    static let archiveLimits = CleanupV3Archive.Limits(entries: 64, bytes: 64 << 20)

    /// Recursive content hash across all filenames and file digests inside `CleanupTaggerV3.mlpackage`
    /// (`v2/runtime.rs::compiled_name`), ensuring weight-only updates invalidate stale `.mlmodelc` caches.
    static func compiledModelName(in folder: URL, package: String = packageName) throws -> String {
        let packageURL = folder.appendingPathComponent(package, isDirectory: true)
        var hasher = SHA256()
        try hashDirectoryContents(at: packageURL, into: &hasher)
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        let stem = package.hasSuffix(".mlpackage")
            ? String(package.dropLast(".mlpackage".count))
            : package
        return "\(stem).\(digest.prefix(16)).mlmodelc"
    }

    private static func hashDirectoryContents(at directory: URL, into hasher: inout SHA256) throws {
        let fm = FileManager.default
        let urls = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.isDirectoryKey])
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        for entry in urls {
            hasher.update(data: Data(entry.lastPathComponent.utf8))
            if isDirectory(entry, fileManager: fm) {
                try hashDirectoryContents(at: entry, into: &hasher)
            } else {
                let fileDigest = try sha256(of: entry)
                hasher.update(data: Data(fileDigest.utf8))
            }
        }
    }

    static func resolveCompiledModelURL(
        in folder: URL,
        compile: (URL, URL) throws -> Void = compilePackage
    ) throws -> URL {
        let fm = FileManager.default
        guard isRegularFile(folder.appendingPathComponent(tokenizerName), fileManager: fm),
              isRegularFile(folder.appendingPathComponent(runtimeName), fileManager: fm) else {
            throw StoreError.notInstalled
        }
        let precompiled = folder.appendingPathComponent(precompiledName, isDirectory: true)
        if isDirectory(precompiled, fileManager: fm) {
            return precompiled
        }
        let package = folder.appendingPathComponent(packageName, isDirectory: true)
        guard isDirectory(package, fileManager: fm) else {
            throw StoreError.notInstalled
        }

        let name: String
        do {
            name = try compiledModelName(in: folder, package: packageName)
        } catch {
            throw StoreError.compileFailed(error.localizedDescription)
        }
        let target = folder.appendingPathComponent(name, isDirectory: true)
        if isDirectory(target, fileManager: fm) {
            return target
        }

        let staging = folder.appendingPathComponent(".CleanupTaggerV3.compiling", isDirectory: true)
        try? fm.removeItem(at: staging)
        do {
            try compile(package, staging)
            if isDirectory(target, fileManager: fm) {
                try? fm.removeItem(at: staging)
            } else {
                try fm.moveItem(at: staging, to: target)
            }
        } catch {
            try? fm.removeItem(at: staging)
            throw StoreError.compileFailed(error.localizedDescription)
        }

        if let entries = try? fm.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
            for entry in entries {
                let other = entry.lastPathComponent
                if other != name && other.hasPrefix("CleanupTaggerV3.") && other.hasSuffix(".mlmodelc") {
                    try? fm.removeItem(at: entry)
                }
            }
        }
        return target
    }

    /// Atomic folder installation with `.partial` resumption, SHA-256 + byte verification,
    /// safe zip unpacking, and `.pin` receipt (`src/dictation/cleanup/model.rs::install_folder`).
    static func installFolder(
        artifact: Artifact = taggerV3MacOS,
        modelsDir: URL = modelsDirectory,
        isReady: (URL) -> Bool = { isInstalled(in: $0, requirePin: true) },
        fetchArchive: (URL) async throws -> Void
    ) async throws -> URL {
        let fm = FileManager.default
        try prepareModelsDirectory(modelsDir)
        let target = modelsDir.appendingPathComponent(artifact.root, isDirectory: true)
        if pinMatches(in: target, artifact: artifact) && isReady(target) {
            return target
        }

        let partial = artifact.partialURL(in: modelsDir)
        if let existingSize = fileSize(of: partial), existingSize > artifact.bytes {
            try? fm.removeItem(at: partial)
        }

        try await fetchArchive(partial)

        do {
            try verifyArchive(at: partial, artifact: artifact)
        } catch {
            try? fm.removeItem(at: partial)
            throw error
        }

        let staging = modelsDir.appendingPathComponent(".\(artifact.name).unpacking", isDirectory: true)
        try? fm.removeItem(at: staging)
        try fm.createDirectory(at: staging, withIntermediateDirectories: true)

        do {
            try CleanupV3Archive.unpack(
                archive: partial,
                destination: staging,
                root: artifact.root,
                limits: archiveLimits
            )
            let extracted = staging.appendingPathComponent(artifact.root, isDirectory: true)
            try Data(artifact.sha256.utf8).write(to: extracted.appendingPathComponent(pinName), options: .atomic)
            guard isReady(extracted) else {
                throw StoreError.invalidBundle
            }
            if fm.fileExists(atPath: target.path) {
                try fm.removeItem(at: target)
            }
            try fm.moveItem(at: extracted, to: target)
            try? fm.removeItem(at: staging)
            try? fm.removeItem(at: partial)
            return target
        } catch {
            try? fm.removeItem(at: staging)
            try? fm.removeItem(at: partial)
            throw error
        }
    }

    /// Downloads the archive into `partial`, resuming what an earlier download left there.
    /// `progress` gets the bytes on disk so far.
    static func fetchArchive(
        artifact: Artifact = taggerV3MacOS,
        to partial: URL,
        session: URLSession = .shared,
        progress: (@Sendable (Int64) -> Void)? = nil
    ) async throws {
        let offset = fileSize(of: partial) ?? 0
        guard offset < artifact.bytes else { return }
        var request = URLRequest(url: artifact.downloadURL)
        if offset > 0 {
            request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range")
        }
        let writer = try CleanupArchiveWriter(url: partial, offset: offset, progress: progress)
        try await writer.run(request, session: session)
    }

    static func verifyArchive(at archive: URL, artifact: Artifact) throws {
        let got = fileSize(of: archive) ?? 0
        guard got == artifact.bytes else {
            throw StoreError.sizeMismatch(got: got, expected: artifact.bytes)
        }
        guard try sha256(of: archive) == artifact.sha256 else {
            throw StoreError.checksumMismatch
        }
    }

    static func sha256(of url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while try autoreleasepool(invoking: {
            guard let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty else { return false }
            hasher.update(data: chunk)
            return true
        }) {}
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private static func compilePackage(from source: URL, to destination: URL) throws {
        let box = CleanupCompileResultBox()
        let done = DispatchSemaphore(value: 0)
        Task.detached(priority: .utility) {
            do {
                let temporary = try await MLModel.compileModel(at: source)
                box.set(.success(temporary))
            } catch {
                box.set(.failure(error))
            }
            done.signal()
        }
        done.wait()
        let temporary = try box.get()
        do {
            try FileManager.default.moveItem(at: temporary, to: destination)
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }
}

private nonisolated final class CleanupCompileResultBox: @unchecked Sendable {
    private let lock = NSLock()
    private var result: Result<URL, Error> = .failure(
        CleanupV3ModelStore.StoreError.compileFailed("the cleanup model did not compile")
    )

    func set(_ value: Result<URL, Error>) {
        lock.withLock { result = value }
    }

    func get() throws -> URL {
        try lock.withLock { try result.get() }
    }
}

private nonisolated final class CleanupArchiveWriter: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private let url: URL
    private let offset: Int64
    private let progress: (@Sendable (Int64) -> Void)?
    private var written: Int64 = 0
    private var handle: FileHandle?
    private var failure: Error?
    private var continuation: CheckedContinuation<Void, Error>?

    init(url: URL, offset: Int64, progress: (@Sendable (Int64) -> Void)?) throws {
        self.url = url
        self.offset = offset
        self.progress = progress
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
    }

    func run(_ request: URLRequest, session: URLSession) async throws {
        let task = session.dataTask(with: request)
        task.delegate = self
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                lock.withLock { self.continuation = continuation }
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let opened: Bool = lock.withLock {
            guard status == 200 || status == 206, let handle = try? FileHandle(forWritingTo: url) else {
                failure = CleanupV3ModelStore.StoreError.badStatus(status)
                return false
            }
            let start = status == 206 ? offset : 0
            try? handle.truncate(atOffset: UInt64(start))
            _ = try? handle.seekToEnd()
            self.handle = handle
            written = start
            return true
        }
        completionHandler(opened ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let total: Int64? = lock.withLock {
            guard let handle else { return nil }
            do {
                try handle.write(contentsOf: data)
                written += Int64(data.count)
                return written
            } catch {
                failure = error
                dataTask.cancel()
                return nil
            }
        }
        if let total { progress?(total) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let (continuation, result): (CheckedContinuation<Void, Error>?, Error?) = lock.withLock {
            try? handle?.close()
            handle = nil
            let continuation = self.continuation
            self.continuation = nil
            return (continuation, failure ?? error)
        }
        if let result {
            continuation?.resume(throwing: result)
        } else {
            continuation?.resume()
        }
    }
}
#endif
