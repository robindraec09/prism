// The XCTest boundary of the runner: snapshots, taps, app launch and device facts.
// Called on the main thread only (the executor, docs/design/protocol.md §4.2).

import UIKit
import XCTest

final class XCTestBackend: AgentBackend {
  static let springboardId = "com.apple.springboard"

  /// The session's app; `nil` means springboard (system screens).
  private var app: XCUIApplication?
  private lazy var springboard = XCUIApplication(bundleIdentifier: XCTestBackend.springboardId)

  private var target: XCUIApplication { app ?? springboard }
  /// Taps through the XCTest daemon (private, fast) instead of `XCUICoordinate.tap()`.
  private let synthesizeTaps: Bool
  /// `UIInterfaceOrientation` of the target at its last capture (1 = portrait).
  private var interfaceOrientation = 1
  /// Spike diagnostics of the last tap.
  var lastTapDebug: JSONObject = [:]

  init(synthesizeTaps: Bool) {
    self.synthesizeTaps = synthesizeTaps
  }

  func deviceInfo() throws -> JSONObject {
    let env = ProcessInfo.processInfo.environment
    // Not `UIScreen.main.bounds`: the XCTRunner app has no launch screen, so it runs in the
    // legacy 320 x 480 mode. Springboard's frame is the real screen.
    let bounds = springboard.frame
    let screen = ScreenInfo(
      width: Double(bounds.width), height: Double(bounds.height),
      scale: Double(UIScreen.main.scale), rotation: XCTestBackend.deviceRotation())
    #if targetEnvironment(simulator)
      let emulator = true
    #else
      let emulator = false
    #endif
    return [
      "platform": "ios",
      "osVersion": UIDevice.current.systemVersion,
      "model": env["SIMULATOR_MODEL_IDENTIFIER"] ?? UIDevice.current.model,
      "emulator": emulator,
      "screen": screen.json,
      "locale": Locale.current.identifier,
      "timeZone": TimeZone.current.identifier,
    ]
  }

  func launchApp(id: String, args: [String], env: [String: String]) throws -> Double {
    let a = XCUIApplication(bundleIdentifier: id)
    a.launchArguments = args
    a.launchEnvironment = env
    let started = Date()
    a.launch()
    app = a
    interfaceOrientation = 1
    return Clock.ms(since: started)
  }

  func resetTarget() {
    app = nil
    interfaceOrientation = 1
  }

  func capture() throws -> CapturedTree {
    let snap = try target.snapshot()
    let info = convert(snap)
    let f = snap.frame
    var rotation = XCTestBackend.deviceRotation()
    // An app can force an orientation the device is not in (XCUIDevice still reports the
    // device). Trust the application frame's shape for portrait vs landscape.
    if f.width > f.height && (rotation == 0 || rotation == 180) { rotation = 90 }
    if f.height > f.width && (rotation == 90 || rotation == 270) { rotation = 0 }
    if f.width > f.height {
      // Synthesised events need the interface orientation; only landscape pays for the lookup.
      let o = synthesizeTaps ? PrismInterfaceOrientation(target) : 0
      interfaceOrientation = o > 0 ? o : (rotation == 270 ? 4 : 3)
    } else {
      interfaceOrientation = rotation == 180 ? 2 : 1
    }
    let screen = ScreenInfo(
      width: Double(f.width), height: Double(f.height), scale: Double(UIScreen.main.scale),
      rotation: rotation)
    return CapturedTree(app: info, screen: screen, source: app == nil ? "springboard" : "app")
  }

  func tap(x: Double, y: Double) throws {
    if synthesizeTaps {
      // Down, 50 ms, up (as on Android, §9.4), confirmed by XCTest before returning (§9.1).
      let timings = NSMutableDictionary()
      let failure = PrismSynthesizeTap(
        CGPoint(x: x, y: y), interfaceOrientation, 0.05, 5.0, timings)
      lastTapDebug = [
        "interfaceOrientation": interfaceOrientation,
        "submitMs": orNull(timings["submitMs"]), "confirmMs": orNull(timings["confirmMs"]),
      ]
      if let failure = failure {
        throw ProtocolError(
          code: "internal", message: "The runner could not synthesise the tap: \(failure).",
          retryable: false, details: ["reason": failure])
      }
      return
    }
    lastTapDebug = ["interfaceOrientation": interfaceOrientation]
    // Public API: resolves the app and checks for interrupting elements on every call.
    let origin = target.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
    origin.withOffset(CGVector(dx: x, dy: y)).tap()
  }

  // MARK: Helpers

  /// `rotation` (§2.1) from the device orientation: the UI is drawn rotated clockwise by this
  /// many degrees. Device landscape-left (home button on the right) shows the UI rotated 90°.
  static func deviceRotation() -> Int {
    switch XCUIDevice.shared.orientation {
    case .landscapeLeft: return 90
    case .landscapeRight: return 270
    case .portraitUpsideDown: return 180
    default: return 0
    }
  }

  private func convert(_ s: XCUIElementSnapshot) -> ElementInfo {
    let f = s.frame
    return ElementInfo(
      elementType: Int(s.elementType.rawValue),
      identifier: s.identifier,
      label: s.label,
      value: XCTestBackend.stringify(s.value),
      placeholderValue: s.placeholderValue,
      frame: Rect(
        x: Double(f.origin.x), y: Double(f.origin.y), width: Double(f.size.width),
        height: Double(f.size.height)),
      enabled: s.isEnabled,
      selected: s.isSelected,
      children: s.children.map { convert($0) })
  }

  static func stringify(_ value: Any?) -> String? {
    guard let v = value, !(v is NSNull) else { return nil }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return "\(v)"
  }
}
