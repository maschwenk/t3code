import Foundation
import Security

/// Each computer's address and bearer token, kept where a tap can read them while the phone is
/// locked. The app's connection store opens only while the phone is unlocked.
enum QuickReplyRoutes {
  struct Route: Codable, Equatable {
    let baseUrl: String
    let token: String
  }

  private static let service = "com.t3tools.quick-replies"
  private static let account = "routes"

  static func load() -> [String: Route] {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var result: AnyObject?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
      let data = result as? Data
    else { return [:] }
    return (try? JSONDecoder().decode([String: Route].self, from: data)) ?? [:]
  }

  /// Adds or replaces routes. Computers the app is not connected to right now keep theirs.
  static func merge(_ routes: [String: Route]) {
    var stored = load()
    let before = stored
    stored.merge(routes) { _, new in new }
    guard stored != before, let data = try? JSONEncoder().encode(stored) else { return }
    let match: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    SecItemDelete(match as CFDictionary)
    var add = match
    add[kSecValueData as String] = data
    // Readable from the lock screen once the phone has been unlocked since it started.
    add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(add as CFDictionary, nil)
  }
}
