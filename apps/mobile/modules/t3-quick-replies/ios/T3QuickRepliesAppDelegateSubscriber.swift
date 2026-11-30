import ExpoModulesCore
import ExpoNotifications

/// Listens for quick-reply taps from launch, before JavaScript loads, because a tap can wake the
/// app in the background just to answer it.
public final class T3QuickRepliesAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    NotificationCenterManager.shared.addDelegate(QuickReplyResponder.shared)
    return true
  }
}
