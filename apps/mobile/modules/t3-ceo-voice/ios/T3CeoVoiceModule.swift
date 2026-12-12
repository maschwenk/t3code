import ExpoModulesCore

struct CeoVoiceStartOptions: Record {
  /// False in read-aloud: the microphone stays closed until capture is turned on.
  @Field var capture: Bool = true
  /// What the lock screen shows while voice runs.
  @Field var title: String = "CEO mode"
}

struct CeoVoiceStopOptions: Record {
  /// False when another part of the app (a dictation) already took the audio session.
  @Field var deactivate: Bool = true
}

/// CEO mode voice's audio on iOS: the voice-processing microphone and player, headset presses,
/// interruptions and route changes. The voice loop itself runs in JavaScript.
public final class T3CeoVoiceModule: Module, CeoVoiceEngineDelegate {
  public func definition() -> ModuleDefinition {
    Name("T3CeoVoice")

    Events("onMic", "onPlayback", "onRemoteCommand", "onInterruption", "onRoute", "onError")

    // A reloaded JS runtime creates a new module before the old one is released: the newest wins,
    // and a call the old runtime left running stops.
    OnCreate { [weak self] in
      if let self { CeoVoiceEngine.shared.attach(self) }
    }

    AsyncFunction("requestPermission") { () async -> Bool in
      await CeoVoiceEngine.requestPermission()
    }

    AsyncFunction("start") { (options: CeoVoiceStartOptions) throws -> [String: Any] in
      try CeoVoiceEngine.shared.start(capture: options.capture, title: options.title)
    }

    AsyncFunction("stop") { (options: CeoVoiceStopOptions) in
      CeoVoiceEngine.shared.stop(deactivate: options.deactivate)
    }

    AsyncFunction("setCapture") { (on: Bool) throws -> Bool in
      try CeoVoiceEngine.shared.setCapture(on)
    }

    AsyncFunction("resume") { () throws in
      try CeoVoiceEngine.shared.resume()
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

    // Stops the voice only if no newer module took the engine over.
    OnDestroy { [weak self] in
      CeoVoiceEngine.shared.detach(self)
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

  func ceoVoiceInterruption(interrupted: Bool, echoCancellation: Bool) {
    sendEvent("onInterruption", ["interrupted": interrupted, "echoCancellation": echoCancellation])
  }

  func ceoVoiceRoute(_ route: [String: Any]) {
    sendEvent("onRoute", route)
  }

  func ceoVoiceError(_ message: String) {
    sendEvent("onError", ["message": message])
  }
}
