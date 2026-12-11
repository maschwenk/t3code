import Foundation

/// When to rebuild the engine after the audio hardware changed. Changes come in bursts: AirPods
/// switching to their headset profile post two within a quarter second, and each can stop the
/// engine. A trailing debounce merges a burst into one rebuild, `settle` after its last change;
/// no change is dropped.
struct RebuildSchedule {
  static let settle = 0.25
  /// When the pending rebuild runs, on the system uptime clock; nil when none is pending.
  private(set) var due: Double?

  /// A change at `now` moves the pending rebuild to `settle` after it.
  mutating func changed(at now: Double) {
    due = now + Self.settle
  }

  /// A timer set for a change fired at `now`: true when no later change moved the rebuild on.
  mutating func fire(at now: Double) -> Bool {
    // Timers can fire a hair early against the uptime clock.
    guard let due, now >= due - 0.002 else { return false }
    self.due = nil
    return true
  }

  mutating func cancel() {
    due = nil
  }
}

/// What a settled burst of changes calls for.
enum RebuildDecision: Equatable {
  /// New hardware formats: a new engine, connected for them.
  case rebuild
  /// Stopped at the same formats: start the same engine again. A new engine would set up voice
  /// processing again, which can itself report another change.
  case restart
  /// The engine came through running, at the formats it was built with.
  case keep
}

enum ConfigurationChange {
  /// A stopped engine is never left stopped; a new one is built only for new formats.
  static func decide(engineRunning: Bool, formatsChanged: Bool) -> RebuildDecision {
    if formatsChanged { return .rebuild }
    return engineRunning ? .keep : .restart
  }
}

/// Caps automatic restarts and rebuilds so a route that never settles ends in an error instead of
/// a loop, counting only the last `window` seconds: a long call with many AirPods swaps stays fine.
struct RebuildBudget {
  static let window = 60.0
  static let limit = 10
  private var spent: [Double] = []

  /// Takes one rebuild at `now`; false when `limit` already ran in the last `window` seconds.
  mutating func spend(at now: Double) -> Bool {
    spent.removeAll { now - $0 >= Self.window }
    guard spent.count < Self.limit else { return false }
    spent.append(now)
    return true
  }
}
