import UIKit

/// A single paint pass for the whole strip. The display link lives only while the
/// recording UI is on screen and never pushes frames through React.
private final class ScopeView: UIView {
  var decibels: () -> Float = { -160 }
  var processing = false
  private let scope = DictationScope()
  private var link: CADisplayLink?
  private var last: CFTimeInterval = 0
  private var afterglow: [Float] = []
  private var decay: Float = 0

  private let edges = CAGradientLayer()

  override func layoutSubviews() {
    super.layoutSubviews()
    edges.frame = bounds
    edges.startPoint = CGPoint(x: 0, y: 0.5)
    edges.endPoint = CGPoint(x: 1, y: 0.5)
    edges.colors = [UIColor.clear.cgColor, UIColor.black.cgColor, UIColor.black.cgColor, UIColor.clear.cgColor]
    let fade = min(0.4, 20 / max(bounds.width, 1))
    edges.locations = [0, NSNumber(value: Double(fade)), NSNumber(value: Double(1 - fade)), 1]
    layer.mask = edges
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    link?.invalidate()
    link = nil
    guard window != nil else { return }
    last = 0
    let display = CADisplayLink(target: self, selector: #selector(tick))
    display.preferredFramesPerSecond = UIAccessibility.isReduceMotionEnabled ? 15 : 60
    display.add(to: .main, forMode: .common)
    link = display
  }

  @objc private func tick(_ display: CADisplayLink) {
    guard window?.windowScene?.activationState == .foregroundActive else { return }
    let dt = Float(last == 0 ? display.duration : display.timestamp - last)
    last = display.timestamp
    let reduced = UIAccessibility.isReduceMotionEnabled
    scope.advance(dt: dt, decibels: decibels(), processing: processing, reduced: reduced)
    decay = exp(-dt / 0.15)
    setNeedsDisplay()
  }

  override func draw(_ rect: CGRect) {
    guard let context = UIGraphicsGetCurrentContext(), bounds.width > 8 else { return }
    let dark = traitCollection.userInterfaceStyle == .dark
    let scale = max(1, contentScaleFactor)
    let pitch = (2.7 * scale).rounded() / scale
    let count = max(2, Int(bounds.width / pitch) - 1)
    let rows = 11
    if afterglow.count != count * rows {
      afterglow = Array(repeating: 0, count: count * rows)
    }
    let ink = dark
      ? UIColor(red: 0.98, green: 0.96, blue: 0.92, alpha: 1)
      : UIColor(red: 0.4, green: 0.31, blue: 0.2, alpha: 1)
    context.setFillColor(ink.cgColor)
    let radius = pitch * 0.35
    let traces = [CGMutablePath(), CGMutablePath()]
    for i in 0..<count {
      let (a, b) = scope.column(i, count: count, pitch: Float(pitch), halfHeight: 4.45)
      let x = bounds.midX + (CGFloat(i) - CGFloat(count - 1) / 2) * pitch
      for (n, point) in [a, b].enumerated() {
        let dot = CGPoint(x: x, y: bounds.midY + CGFloat(point.x) * pitch)
        if i == 0 { traces[n].move(to: dot) } else { traces[n].addLine(to: dot) }
      }
      for j in 0..<rows {
        let row = j - rows / 2
        let y = bounds.midY + CGFloat(row) * pitch
        let index = i * rows + j
        let da = Float(row) - a.x
        let db = Float(row) - b.x
        let intensity = 1 - (1 - a.y * exp(-3 * da * da)) * (1 - b.y * exp(-3 * db * db))
        let light = max(intensity, afterglow[index] * decay)
        afterglow[index] = light
        context.setAlpha((dark ? 0.034 : 0.08) + 0.91 * CGFloat(light))
        context.fillEllipse(in: CGRect(x: x - radius, y: y - radius, width: 2 * radius, height: 2 * radius))
      }
    }
    // Cast just the shadow of the paths, leaving the individual dots visible.
    let offset = bounds.height * 2
    context.translateBy(x: 0, y: -offset)
    context.setAlpha(1)
    context.setStrokeColor(ink.cgColor)
    context.setLineWidth(4)
    context.setShadow(
      offset: CGSize(width: 0, height: offset),
      blur: 9,
      color: ink.withAlphaComponent((dark ? 0.095 : 0.055) * CGFloat(1 + scope.level)).cgColor)
    for path in traces {
      context.addPath(path)
    }
    context.strokePath()
  }
}

final class DictationPanel: UIView {
  var onCancel: (() -> Void)?
  var onFinish: (() -> Void)?
  var decibels: () -> Float = { -160 } { didSet { scope.decibels = decibels } }
  private let scope = ScopeView()
  private let words = LiveWordsView()
  private let cancel = UIButton(type: .system)
  private let finish = UIButton(type: .system)
  private let spinner = UIActivityIndicatorView(style: .medium)
  private var phase = ""

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = UIColor { $0.userInterfaceStyle == .dark
      ? UIColor(red: 0.153, green: 0.153, blue: 0.161, alpha: 1)
      : .secondarySystemBackground
    }
    layer.cornerRadius = 24
    layer.cornerCurve = .continuous
    scope.backgroundColor = .clear
    scope.isAccessibilityElement = true
    scope.accessibilityTraits = .staticText
    addSubview(scope)
    for button in [cancel, finish] {
      button.tintColor = .label
      button.setPreferredSymbolConfiguration(.init(pointSize: 16, weight: .medium), forImageIn: .normal)
      button.setBackgroundImage(UIImage(
        systemName: "circle.fill",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 34))?.withTintColor(
          UIColor.label.withAlphaComponent(button === finish ? 0.14 : 0.075),
          renderingMode: .alwaysOriginal), for: .normal)
      addSubview(button)
    }
    cancel.setImage(UIImage(systemName: "xmark"), for: .normal)
    cancel.addAction(UIAction { [weak self] _ in self?.onCancel?() }, for: .touchUpInside)
    finish.addAction(UIAction { [weak self] _ in self?.onFinish?() }, for: .touchUpInside)
    spinner.isUserInteractionEnabled = false
    addSubview(spinner)
    words.isAccessibilityElement = true
    words.accessibilityTraits = .staticText
    addSubview(words)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("Use init(frame:)") }

  override func layoutSubviews() {
    super.layoutSubviews()
    let width = min(620, max(0, bounds.width - 32))
    let left = bounds.midX - width / 2
    finish.frame = CGRect(x: left + width - 40, y: 6, width: 44, height: 44)
    cancel.frame = finish.frame.offsetBy(dx: -44, dy: 0)
    spinner.center = finish.center
    scope.frame = CGRect(x: left, y: 10, width: max(0, cancel.frame.minX - left - 4), height: 36)
    words.font = .systemFont(ofSize: width < 340 ? 20 : 23)
    words.frame = CGRect(x: left, y: 59 - LiveWordsView.edge, width: width,
                         height: max(0, bounds.height - 67 + LiveWordsView.edge))
  }

  func update(phase: String, status: String, labels: (cancel: String, finish: String),
              settled: String, tentative: String) {
    let recording = phase == "recording"
    scope.accessibilityLabel = status
    cancel.accessibilityLabel = labels.cancel
    finish.accessibilityLabel = recording ? labels.finish : status
    if phase != self.phase {
      self.phase = phase
      scope.processing = phase == "transcribing" || phase == "post-processing"
      finish.isEnabled = recording
      UIView.transition(with: finish, duration: UIAccessibility.isReduceMotionEnabled ? 0 : 0.18,
                        options: [.transitionCrossDissolve, .allowUserInteraction, .beginFromCurrentState]) {
        self.finish.setImage(recording ? UIImage(systemName: "checkmark") : nil, for: .normal)
      }
      if recording { spinner.stopAnimating() } else { spinner.startAnimating() }
    }
    let text = [settled, tentative].filter { !$0.isEmpty }.joined(separator: " ")
    if text.isEmpty { words.placeholder = status }
    words.accessibilityLabel = text
    words.isAccessibilityElement = !text.isEmpty
    words.show(text: text, settled: settled.count)
  }
}
