import ExpoModulesCore

struct CeoVoiceStartOptions: Record {
  /// False in read-aloud: no microphone audio goes out until capture is turned on.
  @Field var capture: Bool = true
  /// What the lock screen shows while voice runs.
  @Field var title: String = "CEO mode"
}

/// CEO mode voice's audio on iOS: the voice-processing microphone and player, headset presses,
/// interruptions and route changes. The voice loop itself runs in JavaScript.
public final class T3CeoVoiceModule: Module, CeoVoiceEngineDelegate {
  public func definition() -> ModuleDefinition {
    Name("T3CeoVoice")

    Events("onMic", "onPlayback", "onRemoteCommand", "onInterruption", "onRoute", "onError")

    // A reloaded JS runtime creates a new module before the old one is released, so the newest wins.
    OnCreate { [weak self] in
      CeoVoiceEngine.shared.delegate = self
    }

    AsyncFunction("requestPermission") { () async -> Bool in
      await CeoVoiceEngine.requestPermission()
    }

    AsyncFunction("start") { (options: CeoVoiceStartOptions) throws -> [String: Any] in
      try CeoVoiceEngine.shared.start(capture: options.capture, title: options.title)
    }

    AsyncFunction("stop") {
      CeoVoiceEngine.shared.stop()
    }

    Function("enqueue") { (pcm: String) in
      CeoVoiceEngine.shared.enqueue(pcm)
    }

    Function("clear") {
      CeoVoiceEngine.shared.clear()
    }

    Function("setWorkingCue") { (on: Bool) in
      CeoVoiceEngine.shared.setCue(on)
    }

    Function("setCapture") { (on: Bool) in
      CeoVoiceEngine.shared.setCapture(on)
    }

    OnDestroy {
      CeoVoiceEngine.shared.stop()
    }
  }

  func ceoVoiceMic(pcm: String, level: Double, durationMs: Double, heardCue: Bool) {
    sendEvent("onMic", ["pcm": pcm, "level": level, "durationMs": durationMs, "heardCue": heardCue])
  }

  func ceoVoicePlayback(playing: Bool) {
    sendEvent("onPlayback", ["playing": playing])
  }

  func ceoVoiceRemoteCommand(_ command: String) {
    sendEvent("onRemoteCommand", ["command": command])
  }

  func ceoVoiceInterruption(interrupted: Bool) {
    sendEvent("onInterruption", ["interrupted": interrupted])
  }

  func ceoVoiceRoute(_ route: [String: Any]) {
    sendEvent("onRoute", route)
  }

  func ceoVoiceError(_ message: String) {
    sendEvent("onError", ["message": message])
  }
}
