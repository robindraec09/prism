// PrismFixture: a tiny UIKit app for the P0-10 spike. It gives the runner known screens to
// measure, and records which view really received each touch, so the provisional hit test of
// docs/design/protocol.md §9.2 can be checked against UIKit's own hit testing.
//
// Launch argument `-prismScenario <name>` picks the screen (see Scenarios.swift).

import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
  var window: UIWindow?
  let scenario = UserDefaults.standard.string(forKey: "prismScenario") ?? "basic"

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    let w = ProbeWindow(frame: UIScreen.main.bounds)
    w.accessibilityIdentifier = "fixture.window"
    w.rootViewController = Scenarios.make(scenario)
    w.makeKeyAndVisible()
    window = w
    Probe.reset()
    return true
  }

  func application(
    _ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?
  ) -> UIInterfaceOrientationMask {
    switch scenario {
    case "landscape": return .landscapeRight
    case "landscapeLeft": return .landscapeLeft
    default: return .portrait
    }
  }
}

/// Records the view UIKit delivered each touch to: the nearest `accessibilityIdentifier` on its
/// superview chain, the touch number, the view's class and the touch location in window
/// coordinates, as `<id>#<n>#<class>#<x>,<y>`.
final class ProbeWindow: UIWindow {
  override func sendEvent(_ event: UIEvent) {
    if event.type == .touches, let touches = event.allTouches {
      for t in touches where t.phase == .began {
        Probe.record(t.view, at: t.location(in: nil))
      }
    }
    super.sendEvent(event)
  }
}

enum Probe {
  private static var count = 0

  /// `Documents/prism-lastHit.txt` in the app's data container. The host reads it through
  /// `xcrun simctl get_app_container <udid> io.prismtest.fixture data`. A file keeps the ground
  /// truth out of the accessibility tree, so it cannot change the hit test it checks.
  static let fileURL: URL = {
    let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    return docs.appendingPathComponent("prism-lastHit.txt")
  }()

  static func reset() {
    try? "none#0".write(to: fileURL, atomically: true, encoding: .utf8)
  }

  static func record(_ view: UIView?, at point: CGPoint) {
    var v = view
    var id: String?
    while let current = v {
      if let i = current.accessibilityIdentifier, !i.isEmpty {
        id = i
        break
      }
      v = current.superview
    }
    count += 1
    let viewClass = view.map { String(describing: type(of: $0)) } ?? "nil"
    let at = "\(Double(point.x)),\(Double(point.y))"
    try? "\(id ?? "none")#\(count)#\(viewClass)#\(at)".write(
      to: fileURL, atomically: true, encoding: .utf8)
  }
}
