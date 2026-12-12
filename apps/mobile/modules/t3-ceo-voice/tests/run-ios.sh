#!/bin/bash
set -euo pipefail
module_dir=$(cd "$(dirname "$0")/.." && pwd)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
# The wire format, the chunker, the working sound and the rebuild rules are plain Swift; the
# engine needs a device.
xcrun swiftc "$module_dir/ios/CeoVoicePcm.swift" "$module_dir/ios/CeoVoiceRules.swift" \
  "$module_dir/tests/ios/main.swift" -o "$output/ceo-voice-tests"
"$output/ceo-voice-tests"
