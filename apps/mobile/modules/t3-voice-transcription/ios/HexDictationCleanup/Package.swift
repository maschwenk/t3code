// swift-tools-version: 6.2
import PackageDescription

// Hex's dictation cleanup (anomalyco/hex, MIT), ported for T3's phone dictation. Files under
// `Hex/` are copied from Hex (see LICENSE.hex) and kept close to it; T3's own code sits beside
// them. Everything but the cleanup tagger's download, checksum, unpacking and Core ML runner is
// plain Foundation, so `swift test` runs Hex's text-rule tests on Linux too.
let package = Package(
  name: "HexDictationCleanup",
  platforms: [.iOS(.v18), .macOS(.v15)],
  products: [.library(name: "HexDictationCleanup", targets: ["HexDictationCleanup"])],
  targets: [
    .target(name: "HexDictationCleanup"),
    .testTarget(
      name: "HexDictationCleanupTests",
      dependencies: ["HexDictationCleanup"],
      resources: [.copy("Fixtures")]
    ),
  ]
)
