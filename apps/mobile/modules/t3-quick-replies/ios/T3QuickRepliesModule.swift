import ExpoModulesCore

/// Lets the app hand native code each computer's address and token, so a notification button can
/// answer without JavaScript.
public final class T3QuickRepliesModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3QuickReplies")

    Function("setRoutes") { (routes: [String: [String: String]]) in
      var parsed: [String: QuickReplyRoutes.Route] = [:]
      for (environmentId, route) in routes {
        guard let baseUrl = route["baseUrl"], let token = route["token"] else { continue }
        parsed[environmentId] = QuickReplyRoutes.Route(baseUrl: baseUrl, token: token)
      }
      QuickReplyRoutes.merge(parsed)
    }
  }
}
