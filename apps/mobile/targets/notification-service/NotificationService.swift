import UserNotifications

/// Gives each T3 Fork alert its own quick-reply buttons. iOS shows only buttons from a category
/// registered before the notification appears, and these labels change with every alert, so each
/// alert registers a category of its own.
final class NotificationService: UNNotificationServiceExtension {
  private static let categoryPrefix = "t3qr."
  private static let actionPrefix = "t3qr:"
  /// Older alerts lose their buttons past this many, never their text.
  private static let keptCategories = 24

  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var content: UNMutableNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
      contentHandler(request.content)
      return
    }
    self.contentHandler = contentHandler
    self.content = content
    guard let category = Self.category(from: content.userInfo) else {
      deliver()
      return
    }
    let center = UNUserNotificationCenter.current()
    center.getNotificationCategories { existing in
      let ours = existing
        .filter { $0.identifier.hasPrefix(Self.categoryPrefix) }
        .sorted { $0.identifier > $1.identifier }
        .prefix(Self.keptCategories - 1)
      let others = existing.filter { !$0.identifier.hasPrefix(Self.categoryPrefix) }
      center.setNotificationCategories(others.union(ours).union([category]))
      // Registration lands asynchronously; an alert shown before it would have no buttons.
      Self.waitForCategory(category.identifier, in: center, attempts: 20) {
        content.categoryIdentifier = category.identifier
        self.deliver()
      }
    }
  }

  override func serviceExtensionTimeWillExpire() {
    deliver()
  }

  private func deliver() {
    guard let contentHandler, let content else { return }
    self.contentHandler = nil
    contentHandler(content)
  }

  private static func waitForCategory(
    _ identifier: String,
    in center: UNUserNotificationCenter,
    attempts: Int,
    then done: @escaping () -> Void
  ) {
    center.getNotificationCategories { categories in
      if attempts <= 1 || categories.contains(where: { $0.identifier == identifier }) {
        done()
        return
      }
      DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) {
        waitForCategory(identifier, in: center, attempts: attempts - 1, then: done)
      }
    }
  }

  /// The alert's buttons as a category, or nil for an alert without quick replies.
  private static func category(from userInfo: [AnyHashable: Any]) -> UNNotificationCategory? {
    guard
      let body = userInfo["body"] as? [String: Any],
      let quickReplies = body["quickReplies"] as? [String: Any],
      let key = quickReplies["key"] as? String,
      let buttons = quickReplies["buttons"] as? [[String: Any]]
    else { return nil }
    let actions: [UNNotificationAction] = buttons.compactMap { button in
      guard let id = button["id"] as? String, let title = button["title"] as? String else {
        return nil
      }
      // No .foreground: a tap answers without opening the app. No .authenticationRequired: the
      // user chose answers from the lock screen over a Face ID prompt.
      if let field = button["textInput"] as? [String: Any] {
        return UNTextInputNotificationAction(
          identifier: actionPrefix + id,
          title: title,
          options: [],
          textInputButtonTitle: field["button"] as? String ?? "Send",
          textInputPlaceholder: field["placeholder"] as? String ?? ""
        )
      }
      return UNNotificationAction(identifier: actionPrefix + id, title: title, options: [])
    }
    guard !actions.isEmpty else { return nil }
    // Newest sorts last by its millisecond prefix, which is how pruning keeps the recent ones.
    let millis = String(format: "%013.0f", Date().timeIntervalSince1970 * 1_000)
    return UNNotificationCategory(
      identifier: "\(categoryPrefix)\(millis).\(key)",
      actions: actions,
      intentIdentifiers: [],
      options: []
    )
  }
}
