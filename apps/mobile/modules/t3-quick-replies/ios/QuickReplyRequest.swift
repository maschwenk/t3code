import Foundation

/// What the computer's `POST /api/push/quick-reply` takes for a tapped button. Button ids are
/// `pill.<index>`, `settle`, `snooze`, `reply`, `choice.<index>` and `answer`, as the computer
/// named them in the alert.
struct QuickReplyRequest {
  let environmentId: String
  let threadId: String
  let body: [String: Any]

  init?(userInfo: [AnyHashable: Any], buttonId: String, typedText: String?) {
    guard
      let alert = userInfo["body"] as? [String: Any],
      let environmentId = alert["environmentId"] as? String,
      let threadId = alert["threadId"] as? String,
      let quickReplies = alert["quickReplies"] as? [String: Any],
      let key = quickReplies["key"] as? String,
      let action = Self.action(quickReplies: quickReplies, buttonId: buttonId, typedText: typedText)
    else { return nil }
    self.environmentId = environmentId
    self.threadId = threadId
    body = ["threadId": threadId, "key": key, "action": action]
  }

  private static func action(
    quickReplies: [String: Any],
    buttonId: String,
    typedText: String?
  ) -> [String: Any]? {
    let parts = buttonId.split(separator: ".", maxSplits: 1).map(String.init)
    let name = parts.first ?? ""
    let index = parts.count > 1 ? Int(parts[1]).flatMap { $0 >= 0 ? $0 : nil } : nil
    let hasIndex = parts.count > 1
    let text = typedText?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

    if let runId = quickReplies["runId"] as? String {
      switch (name, hasIndex) {
      case ("pill", true):
        guard let index else { return nil }
        return ["kind": "pill", "runId": runId, "index": index]
      case ("settle", false):
        return ["kind": "settle", "runId": runId]
      case ("snooze", false):
        return ["kind": "snooze", "runId": runId]
      case ("reply", false):
        return text.isEmpty ? nil : ["kind": "reply", "runId": runId, "text": text]
      default:
        break
      }
    }
    if let requestId = quickReplies["requestId"] as? String,
      let questionId = quickReplies["questionId"] as? String
    {
      switch (name, hasIndex) {
      case ("choice", true):
        guard let index else { return nil }
        return ["kind": "choice", "requestId": requestId, "questionId": questionId, "index": index]
      case ("answer", false):
        return text.isEmpty
          ? nil
          : ["kind": "answer", "requestId": requestId, "questionId": questionId, "text": text]
      default:
        break
      }
    }
    return nil
  }
}
