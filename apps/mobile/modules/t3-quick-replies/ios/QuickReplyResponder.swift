import ExpoNotifications
import UIKit
import UserNotifications

/// Sends a tapped quick-reply button to the computer that sent the alert. expo-notifications calls
/// iOS's completion handler as soon as a tap arrives, so the request runs in a background task
/// here rather than waiting on JavaScript, which may not even be loaded.
final class QuickReplyResponder: NotificationDelegate {
  static let shared = QuickReplyResponder()
  private static let actionPrefix = "t3qr:"
  private static let attempts = 2

  private let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 12
    configuration.waitsForConnectivity = false
    return URLSession(configuration: configuration)
  }()

  func didReceive(
    _ response: UNNotificationResponse,
    completionHandler: @escaping () -> Void
  ) -> Bool {
    guard response.actionIdentifier.hasPrefix(Self.actionPrefix) else { return false }
    let content = response.notification.request.content
    let buttonId = String(response.actionIdentifier.dropFirst(Self.actionPrefix.count))
    let typedText = (response as? UNTextInputNotificationResponse)?.userText
    guard
      let request = QuickReplyRequest(
        userInfo: content.userInfo, buttonId: buttonId, typedText: typedText)
    else {
      notify(content, "Couldn't read that button. Open T3 Fork to answer.")
      return true
    }
    send(request, content: content)
    return true
  }

  private func send(_ request: QuickReplyRequest, content: UNNotificationContent) {
    guard let route = QuickReplyRoutes.load()[request.environmentId],
      let base = URL(string: route.baseUrl),
      let body = try? JSONSerialization.data(withJSONObject: request.body)
    else {
      notify(content, "Open T3 Fork once so this phone can answer from notifications.")
      return
    }
    var urlRequest = URLRequest(url: base.appendingPathComponent("api/push/quick-reply"))
    urlRequest.httpMethod = "POST"
    urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
    urlRequest.setValue("Bearer \(route.token)", forHTTPHeaderField: "Authorization")
    urlRequest.httpBody = body

    let task = BackgroundTask(name: "T3 quick reply")
    attempt(urlRequest, remaining: Self.attempts) { [weak self] outcome in
      switch outcome {
      case .sent:
        break
      case .stale:
        self?.notify(content, "Not sent: the thread moved on since this notification.")
      case .failed:
        self?.notify(content, "Couldn't reach your computer. Open T3 Fork to answer.")
      }
      task.end()
    }
  }

  private enum Outcome { case sent, stale, failed }

  private func attempt(
    _ request: URLRequest,
    remaining: Int,
    done: @escaping (Outcome) -> Void
  ) {
    session.dataTask(with: request) { [weak self] data, response, error in
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      if error == nil, (200..<300).contains(status) {
        let outcome = (data.flatMap { try? JSONSerialization.jsonObject(with: $0) }
          as? [String: Any])?["outcome"] as? String
        done(outcome == "stale" ? .stale : .sent)
        return
      }
      // A retried tap is safe: the computer runs one command per alert.
      if remaining > 1, status == 0 || status >= 500 {
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.5) {
          self?.attempt(request, remaining: remaining - 1, done: done)
        }
        return
      }
      done(.failed)
    }.resume()
  }

  /// Tells the user a tap did nothing, in the same thread group. Tapping it opens the thread.
  private func notify(_ original: UNNotificationContent, _ message: String) {
    let content = UNMutableNotificationContent()
    content.title = original.title
    content.body = message
    content.threadIdentifier = original.threadIdentifier
    var userInfo = original.userInfo
    if var body = userInfo["body"] as? [String: Any] {
      body.removeValue(forKey: "quickReplies")
      userInfo["body"] = body
    }
    content.userInfo = userInfo
    UNUserNotificationCenter.current().add(
      UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
  }
}

/// Keeps the app running until a quick reply finishes, after iOS woke it only for the tap.
private final class BackgroundTask {
  private var identifier: UIBackgroundTaskIdentifier = .invalid
  private let lock = NSLock()

  init(name: String) {
    if Thread.isMainThread {
      begin(name)
    } else {
      DispatchQueue.main.sync { begin(name) }
    }
  }

  private func begin(_ name: String) {
    identifier = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
      self?.end()
    }
  }

  func end() {
    lock.lock()
    let current = identifier
    identifier = .invalid
    lock.unlock()
    guard current != .invalid else { return }
    DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(current) }
  }
}
