import Darwin
import Foundation

/// A 16 kHz mono 16-bit PCM WAV that is whole on disk after every write: each buffer goes
/// straight to the file and the header's sizes are rewritten after it, so a crash or a kill
/// leaves a file that reads back up to the last buffer.
final class WavWriter {
  static let sampleRate = 16_000
  static let headerSize = 44
  static let bytesPerMillisecond = sampleRate * 2 / 1000

  let url: URL
  private var descriptor: Int32
  private(set) var dataBytes = 0

  var frames: Int { dataBytes / 2 }
  var durationMs: Int { dataBytes / Self.bytesPerMillisecond }

  init(url: URL) throws {
    self.url = url
    descriptor = open(url.path, O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0o644)
    guard descriptor >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    do {
      try Self.write(descriptor, Self.header(dataBytes: 0), at: 0)
    } catch {
      Darwin.close(descriptor)
      descriptor = -1
      throw error
    }
  }

  deinit { close() }

  func append(_ samples: UnsafeBufferPointer<Int16>) throws {
    guard descriptor >= 0, !samples.isEmpty else { return }
    let bytes = UnsafeRawBufferPointer(samples)
    try Self.write(descriptor, bytes, at: Self.headerSize + dataBytes)
    dataBytes += bytes.count
    try Self.writeSizes(descriptor, dataBytes: dataBytes)
  }

  func close() {
    guard descriptor >= 0 else { return }
    fsync(descriptor)
    Darwin.close(descriptor)
    descriptor = -1
  }

  /// Rewrites the sizes of one of these files from its real length (a crash leaves them up to
  /// one buffer short) and returns its length in milliseconds. Throws for any other file.
  static func finalize(_ url: URL) throws -> Int {
    let descriptor = open(url.path, O_RDWR | O_CLOEXEC)
    guard descriptor >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    defer { Darwin.close(descriptor) }
    var header = [UInt8](repeating: 0, count: headerSize)
    let read = header.withUnsafeMutableBytes { pread(descriptor, $0.baseAddress, headerSize, 0) }
    // Everything but the two sizes must match the header this writer starts every file with.
    var expected = Self.header(dataBytes: 0)
    guard read == headerSize else { throw CocoaError(.fileReadCorruptFile) }
    for offset in [4, 5, 6, 7, 40, 41, 42, 43] { expected[offset] = header[offset] }
    guard header == expected else { throw CocoaError(.fileReadCorruptFile) }
    var info = stat()
    guard fstat(descriptor, &info) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    let dataBytes = max(0, (Int(info.st_size) - headerSize) & ~1)
    try writeSizes(descriptor, dataBytes: dataBytes)
    fsync(descriptor)
    return dataBytes / bytesPerMillisecond
  }

  static func header(dataBytes: Int) -> [UInt8] {
    var header = [UInt8]()
    header.reserveCapacity(headerSize)
    func ascii(_ text: String) { header += Array(text.utf8) }
    func le32(_ value: Int) { withUnsafeBytes(of: UInt32(value).littleEndian) { header += $0 } }
    func le16(_ value: Int) { withUnsafeBytes(of: UInt16(value).littleEndian) { header += $0 } }
    ascii("RIFF")
    le32(36 + dataBytes)
    ascii("WAVE")
    ascii("fmt ")
    le32(16)
    le16(1)  // PCM
    le16(1)  // mono
    le32(sampleRate)
    le32(sampleRate * 2)  // bytes per second
    le16(2)  // bytes per frame
    le16(16)  // bits per sample
    ascii("data")
    le32(dataBytes)
    return header
  }

  private static func writeSizes(_ descriptor: Int32, dataBytes: Int) throws {
    let full = header(dataBytes: dataBytes)
    try write(descriptor, full[4..<8], at: 4)
    try write(descriptor, full[40..<44], at: 40)
  }

  private static func write(_ descriptor: Int32, _ bytes: some Collection<UInt8>, at offset: Int) throws {
    try Array(bytes).withUnsafeBytes { try write(descriptor, $0, at: offset) }
  }

  private static func write(_ descriptor: Int32, _ bytes: UnsafeRawBufferPointer, at offset: Int) throws {
    guard let base = bytes.baseAddress else { return }
    var written = 0
    while written < bytes.count {
      let result = pwrite(descriptor, base + written, bytes.count - written, off_t(offset + written))
      if result < 0 {
        if errno == EINTR { continue }
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
      }
      written += result
    }
  }
}
