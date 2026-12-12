# Third-Party Notices

## Hex

Live words while dictation records (`ios/LiveWords.swift`) are adapted from Hex's iPhone app:
`AppleLiveTranscriber` (`ios/HEXKeyboard/AppleLiveTranscriber.swift`) and
`LiveTranscriptAccumulator` (`ios/HEXShared/LiveDictation.swift`).

The iOS recording panel adapts the keyboard’s waveform and text animation from
`ios/HEXShared/DotScope.swift` and `ios/HEXShared/LiveWordsView.swift`.

Dictation cleanup (`ios/HexDictationCleanup/`, a Swift package) is ported from Hex's dictation
pipeline (`ios/HEXShared/`) and its cleanup tagger V3 (`ios/HEXMobile/CleanupV3/`), with Hex's
tests. Each ported file names its Hex source in its header; the package carries this license as
`LICENSE.hex`.

- Upstream project: https://github.com/anomalyco/hex
- Revision: `5f009c91640a81c1442cc560d1c3a8433e5c8c58`
- License: MIT, Copyright (c) 2026 Christopher Langton

```
MIT License

Copyright (c) 2026 Christopher Langton

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
