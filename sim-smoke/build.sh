#!/bin/bash
# Builds SimSmoke.app (arm64 iOS simulator) and the test audio into $1. Runs on a macOS runner.
set -euo pipefail
out="$1"
here="$(cd "$(dirname "$0")" && pwd)"
app="$out/SimSmoke.app"
mkdir -p "$out/work" "$app"

brew install uv >/dev/null
uv run --python 3.12 --with coremltools --with numpy python "$here/make_model.py" "$out/work"
xcrun coremlcompiler compile "$out/work/Tiny.mlpackage" "$app"
cp -R "$out/work/Tiny.mlpackage" "$app/"
cp "$out/work/expected.txt" "$app/"

say -o "$out/work/speech.aiff" "The quick brown fox jumps over the lazy dog. Please send the build to the simulator by five o'clock."
afconvert -f WAVE -d LEI16@16000 -c 1 "$out/work/speech.aiff" "$app/speech.wav"
afconvert -f WAVE -d LEI16@48000 -c 1 "$out/work/speech.aiff" "$out/speech-48k.wav"

xcrun -sdk iphonesimulator swiftc -parse-as-library -swift-version 5 -O \
  -target arm64-apple-ios26.0-simulator \
  "$here/SimSmoke.swift" -o "$app/SimSmoke"
plutil -convert binary1 -o "$app/Info.plist" "$here/Info.plist"
codesign --force --sign - --timestamp=none "$app"
ditto -c -k --norsrc --noextattr --keepParent "$app" "$out/SimSmoke.zip"
ls -la "$out"
