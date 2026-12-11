#if canImport(CryptoKit) && canImport(CoreML) && canImport(zlib)
import Foundation
import Synchronization

public enum DictationCleanupModelStatus: Equatable, Sendable {
    case missing
    /// One fraction across the download and the Core ML compile that follows it.
    case downloading(progress: Double, compiling: Bool)
    case ready
}

/// The cleanup tagger's one download (Hex's release asset, checked against its SHA-256 before
/// use), shared by every module instance. The tagger loads when a dictation starts and unloads
/// on memory warnings.
public final class DictationCleanupModel: Sendable {
    public static let shared = DictationCleanupModel()

    /// The archive's bytes fill this much of the bar; unpacking and compiling fill the rest.
    private static let downloadShare = 0.9
    /// Set when the person deletes the model or cancels its download; their Download tap clears it.
    static let declinedKey = "t3.dictationCleanup.modelDeclined"

    private struct Download {
        let task: Task<Bool, Error>
        var progress = 0.0
        var compiling = false
    }

    private let download = Mutex<Download?>(nil)
    private let listener = Mutex<(@Sendable (DictationCleanupModelStatus) -> Void)?>(nil)

    private init() {
        // A download the app was killed during leaves an unpacking folder behind.
        let staging = CleanupV3ModelStore.modelsDirectory
            .appendingPathComponent(".\(CleanupV3ModelStore.taggerV3MacOS.name).unpacking", isDirectory: true)
        try? FileManager.default.removeItem(at: staging)
    }

    public var downloadBytes: Int64 { CleanupV3ModelStore.taggerV3MacOS.bytes }

    public var status: DictationCleanupModelStatus {
        if let download = download.withLock({ $0 }) {
            return .downloading(progress: download.progress, compiling: download.compiling)
        }
        return CleanupV3ModelStore.isInstalled() ? .ready : .missing
    }

    public func setListener(_ next: @escaping @Sendable (DictationCleanupModelStatus) -> Void) {
        listener.withLock { $0 = next }
    }

    /// The person's Download tap. Resolves false when cancelled; a second call joins the download
    /// already running.
    public func download() async throws -> Bool {
        UserDefaults.standard.removeObject(forKey: Self.declinedKey)
        return try await start().value
    }

    /// Starts the download in the background, over any connection, unless the model is here,
    /// is already downloading, or the person deleted it or cancelled its download.
    public func downloadAutomatically() {
        guard !UserDefaults.standard.bool(forKey: Self.declinedKey), !CleanupV3ModelStore.isInstalled() else {
            return
        }
        _ = start()
    }

    public func cancelDownload() {
        UserDefaults.standard.set(true, forKey: Self.declinedKey)
        download.withLock { $0?.task }?.cancel()
    }

    public func delete() async throws {
        UserDefaults.standard.set(true, forKey: Self.declinedKey)
        CleanupV3Engine.shared.unload()
        let running = download.withLock { $0?.task }
        running?.cancel()
        _ = try? await running?.value
        let store = CleanupV3ModelStore.self
        let partial = store.taggerV3MacOS.partialURL(in: store.modelsDirectory)
        try? FileManager.default.removeItem(at: partial)
        if FileManager.default.fileExists(atPath: store.defaultDirectory.path) {
            try FileManager.default.removeItem(at: store.defaultDirectory)
        }
        notify()
    }

    /// Loads the tagger in the background so the dictation that is starting finds it warm.
    public func prepare() {
        CleanupV3Engine.shared.prepare()
    }

    /// The download already running, or a new one.
    private func start() -> Task<Bool, Error> {
        let task = download.withLock { current in
            if let current { return current.task }
            let task = Task { try await self.fetch() }
            current = Download(task: task)
            return task
        }
        notify()
        return task
    }

    private func fetch() async throws -> Bool {
        defer {
            download.withLock { $0 = nil }
            notify()
        }
        let store = CleanupV3ModelStore.self
        let total = Double(store.taggerV3MacOS.bytes)
        do {
            let folder = try await store.installFolder { partial in
                try await store.fetchArchive(to: partial) { [weak self] bytes in
                    self?.advance(to: Self.downloadShare * min(1, Double(bytes) / total))
                }
                try Task.checkCancellation()
                self.advance(to: Self.downloadShare, compiling: true)
            }
            try Task.checkCancellation()
            self.advance(to: Self.downloadShare, compiling: true)
            // Compiling waits on Core ML, so it runs off Swift's cooperative threads.
            _ = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<URL, Error>) in
                DispatchQueue.global(qos: .utility).async {
                    continuation.resume(with: Result { try store.resolveCompiledModelURL(in: folder) })
                }
            }
            CleanupV3Engine.shared.prepare()
            return true
        } catch {
            // A partial archive stays so the next download resumes it; a folder whose model
            // does not compile goes, so Settings never offers a model that cannot load.
            if case CleanupV3ModelStore.StoreError.compileFailed = error {
                try? FileManager.default.removeItem(at: store.defaultDirectory)
            }
            if Task.isCancelled { return false }
            throw error
        }
    }

    /// Moves the bar forward and reports it once it moves a whole percent or the phase changes.
    private func advance(to progress: Double, compiling: Bool = false) {
        let moved = download.withLock { current -> Bool in
            guard var next = current else { return false }
            let before = next
            next.progress = max(before.progress, min(1, progress))
            next.compiling = before.compiling || compiling
            current = next
            return (next.progress * 100).rounded(.down) > (before.progress * 100).rounded(.down)
                || next.compiling != before.compiling
        }
        if moved { notify() }
    }

    private func notify() {
        let status = self.status
        listener.withLock { $0 }?(status)
    }
}
#endif
