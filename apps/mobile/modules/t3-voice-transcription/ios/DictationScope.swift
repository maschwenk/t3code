// Adapted from anomalyco/hex 5f009c9, ios/HEXShared/DotScope.swift.
// MIT License, Copyright (c) 2026 Christopher Langton. See THIRD_PARTY_NOTICES.md.
import Foundation

nonisolated struct DotScopeAutoLevel: Equatable, Sendable {
    private static let minSpan: Float = 16.0
    private static let range: Float = 24.0
    private static let roomMargin: Float = 5.0
    private static let attack: Float = 0.04
    private static let roomFall: Float = 0.30
    private static let roomRise: Float = 6.0

    var peak: Float = -30.0
    var room: Float = -55.0

    mutating func step(loudness: Float, dt: Float, release: Float, noiseFloor: Float) -> Float {
        let db = max(loudness, -120.0)
        func follow(_ value: inout Float, _ target: Float, _ time: Float) {
            value += (target - value) * (1.0 - exp(-dt / max(time, 1e-3)))
        }
        follow(&room, db, db < room ? Self.roomFall : Self.roomRise)
        let lowest = max(room, noiseFloor) + Self.minSpan
        if db > peak {
            follow(&peak, db, Self.attack)
        } else {
            follow(&peak, lowest, release)
        }
        peak = max(peak, lowest)
        let low = max(max(room, noiseFloor) + Self.roomMargin, peak - Self.range)
        return min(1.0, max(0.0, (db - low) / max(peak - low, 1.0)))
    }
}

/// The keyboard strip's two traces. Integrate at 240 Hz independently of display refresh.
/// A syllable travels from the middle to the ends at 210 points per second.
final class DictationScope {
    private static let stepDt: Float = 1.0 / 240.0
    private static let historyCount = 512
    private static let speeds = SIMD4<Float>(0.8, 1.25, 1.85, 2.6)
    private static let baseWeights = SIMD4<Float>(0.55, 0.42, 0.30, 0.20)
    private static let spatialFreqs = SIMD4<Float>(1.4, 2.4, 3.8, 5.6)
    private static let tau: Float = 2 * .pi

    private struct Voice {
        var level: Float = 0
        var band: Float = 0

        mutating func step(raw: Float, h: Float) {
            let tLevel: Float = raw > level ? 0.035 : 0.095
            level += (raw - level) * (1.0 - exp(-h / tLevel))
            let tBand: Float = raw > band ? 0.025 : 0.14
            band += (raw - band) * (1.0 - exp(-h / tBand))
        }
    }

    private struct Trace {
        var envelope: Float = 0
        var amplitude: Float = 0
        var amplitudeVelocity: Float = 0
        var phases: SIMD4<Float>
        var history: [Float]
        var head: Int = 0

        init(phases: SIMD4<Float>) {
            self.phases = phases
            self.history = Array(repeating: 0, count: DictationScope.historyCount * 5)
        }

        mutating func tick(voice: Voice, live: Float, speed: Float, h: Float) {
            func follow(_ value: inout Float, _ target: Float, _ rise: Float, _ fall: Float) {
                let t = target > value ? rise : fall
                value += (target - value) * (1.0 - exp(-h / max(t, 1e-4)))
            }
            follow(&envelope, voice.level, 0.022, 0.15)
            let w = DictationScope.tau * 6.5
            let z: Float = 0.52
            amplitudeVelocity += (-w * w * (amplitude - envelope) - 2.0 * z * w * amplitudeVelocity) * h
            amplitude += amplitudeVelocity * h

            let go = 0.6 + 1.1 * min(1.0, envelope * 1.6)
            let s = DictationScope.speeds
            let stepFactors = s * (h * DictationScope.tau * go * speed)
            phases += stepFactors
            for lane in 0..<4 where phases[lane] >= DictationScope.tau {
                phases[lane] = phases[lane].truncatingRemainder(dividingBy: DictationScope.tau)
            }

            let emphasis = 0.35 + 0.65 * min(2.0, voice.band / (voice.band + 0.06))
            let offset = head * 5
            let amp = max(0.0, amplitude) * live
            let b = DictationScope.baseWeights
            history[offset] = amp
            history[offset + 1] = amp * b[0] * emphasis
            history[offset + 2] = amp * b[1] * emphasis
            history[offset + 3] = amp * b[2] * emphasis
            history[offset + 4] = amp * b[3] * emphasis
            head = (head + 1) % DictationScope.historyCount
        }

        func past(delay: Float, channel: Int) -> Float {
            let count = DictationScope.historyCount
            let d = min(delay / DictationScope.stepDt, Float(count - 2))
            let i = Int(floor(d))
            let k = d - Float(i)
            let a = (head + 2 * count - 1 - i) % count
            let b = (a + count - 1) % count
            return history[a * 5 + channel] * (1.0 - k) + history[b * 5 + channel] * k
        }
    }

    private var auto = DotScopeAutoLevel()
    private(set) var level: Float = 0
    private var voices = (Voice(), Voice())
    private var traces = (
        Trace(phases: SIMD4<Float>(0.1, 1.7, 3.3, 4.6)),
        Trace(phases: SIMD4<Float>(2.4, 0.6, 5.1, 1.9))
    )
    private var live: Float = 0
    private var carrier: Float = 0
    private var time: Float = 0

    private var pending: Float = 0
    private var working: Float = 0

    func advance(dt: Float, decibels: Float, processing: Bool, reduced: Bool) {
        pending += min(0.1, max(0, dt))
        while pending >= Self.stepDt {
            let h = Self.stepDt
            pending -= h
            level = processing ? 0 : auto.step(loudness: decibels, dt: h, release: 3, noiseFloor: -60)
            let input = min(1, level * 1.18)
            voices.0.step(raw: input, h: h)
            voices.1.step(raw: input * 0.85, h: h)
            live += ((processing ? 0 : 1) - live) * (1 - exp(-h / (processing ? 0.36 : 0.22)))
            working += ((processing ? 1 : 0) - working) * (1 - exp(-h / 0.25))
            let speed: Float = reduced ? 0 : 1
            traces.0.tick(voice: voices.0, live: live, speed: speed, h: h)
            traces.1.tick(voice: voices.1, live: live, speed: speed, h: h)
            carrier += h * Self.tau * (0.14 + 0.22 * level + 0.55 * working) * speed
            time += h * speed
        }
    }

    /// Vertical offset in dot pitches and brightness at one column.
    func column(_ index: Int, count: Int, pitch: Float, halfHeight: Float) -> (SIMD2<Float>, SIMD2<Float>) {
        let x = Float(index) / Float(count - 1)
        let distance = abs(x - 0.5) * Float(count - 1) * pitch
        let delay = distance / 210
        let edge = min(1, min(x, 1 - x) * Float(count - 1) * pitch / 18)
        let reach = 1 - 0.48 * pow(2 * abs(x - 0.5), 2)
        let breath = 0.5 + 0.5 * sin(time * Self.tau / 5.5)
        let rest = (0.55 + 0.35 * breath) * (0.35 + 0.65 * live) + working * 1.1
        let helix = sin(Self.tau * 2.1 * x - carrier)
        let frequencies = Self.spatialFreqs
        func point(_ trace: Trace, sign: Float) -> SIMD2<Float> {
            let amplitude = trace.past(delay: delay, channel: 0)
            let p = trace.phases
            var spread: Float = 0
            spread += trace.past(delay: delay, channel: 1) * sin(Self.tau * frequencies[0] * x - p[0])
            spread += trace.past(delay: delay, channel: 2) * sin(Self.tau * frequencies[1] * x - p[1])
            spread += trace.past(delay: delay, channel: 3) * sin(Self.tau * frequencies[2] * x - p[2])
            spread += trace.past(delay: delay, channel: 4) * sin(Self.tau * frequencies[3] * x - p[3])
            let braid = (rest + halfHeight * 0.55 * amplitude * reach) * helix
            let y = halfHeight * tanh(braid / halfHeight + 0.72 * spread * reach)
            let intensity = 0.30 + 0.70 * min(1, amplitude * 1.8 + 0.4 * working)
            return SIMD2(sign * y * edge, intensity * edge)
        }
        return (point(traces.0, sign: 1), point(traces.1, sign: -1))
    }
}
