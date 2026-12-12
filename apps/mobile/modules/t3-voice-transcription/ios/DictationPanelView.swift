import ExpoModulesCore
import UIKit

final class DictationPanelView: ExpoView {
  let onCancel = EventDispatcher()
  let onFinish = EventDispatcher()
  private let panel = DictationPanel()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    panel.decibels = { VoiceCaptureActivity.decibels.withLock { $0 } }
    panel.onCancel = { [weak self] in self?.onCancel() }
    panel.onFinish = { [weak self] in self?.onFinish() }
    addSubview(panel)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    panel.frame = bounds
  }

  func apply(_ content: [String: String]) {
    panel.overrideUserInterfaceStyle = content["appearance"] == "dark" ? .dark : .light
    panel.update(
      phase: content["phase"] ?? "", status: content["status"] ?? "",
      labels: (content["cancelLabel"] ?? "", content["finishLabel"] ?? ""),
      settled: content["settled"] ?? "", tentative: content["tentative"] ?? "")
  }
}
