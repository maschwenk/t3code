#!/bin/bash
set -euo pipefail
# The voice engine itself on an iOS simulator: real AVAudioEngine, AVAudioSession and playback,
# with test engines that stop or fail the way hardware does. Needs Xcode with an iOS simulator
# runtime; boot an iPhone simulator first, or name one in CEO_VOICE_SIMULATOR.
module_dir=$(cd "$(dirname "$0")/.." && pwd)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
target=arm64-apple-ios18.0-simulator
xcrun --sdk iphonesimulator clang -target "$target" -isysroot "$sdk" -fobjc-arc \
  -c "$module_dir/ios/T3CeoVoiceCatch.m" -o "$output/catch.o"
xcrun --sdk iphonesimulator swiftc -target "$target" -sdk "$sdk" \
  -import-objc-header "$module_dir/ios/T3CeoVoiceCatch.h" \
  "$module_dir/ios/CeoVoiceEngine.swift" "$module_dir/ios/CeoVoicePcm.swift" \
  "$module_dir/ios/CeoVoiceRules.swift" "$module_dir/tests/ios-engine/main.swift" \
  "$output/catch.o" -o "$output/ceo-voice-engine-tests"
xcrun simctl spawn "${CEO_VOICE_SIMULATOR:-booted}" "$output/ceo-voice-engine-tests"
