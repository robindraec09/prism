// Entry point of the Prism iOS runner (P0-10 spike). One long-running UI test serves the
// host<->agent protocol (docs/design/protocol.md) until the idle timeout or until the host stops
// the run. Started by the host with:
//
//   TEST_RUNNER_PRISM_PORT=<port> TEST_RUNNER_PRISM_TOKEN=<token> \
//   xcodebuild test-without-building -project PrismRunner.xcodeproj -scheme PrismRunner \
//     -destination id=<udid> -only-testing:PrismRunner/PrismRunnerTests/testRunAgent
//
// The design follows WebDriverAgent's runner (a UI test that keeps the main run loop spinning and
// serves HTTP); no WebDriverAgent code is copied. See THIRD_PARTY.md.

import XCTest

final class PrismRunnerTests: XCTestCase {
  override func setUp() {
    super.setUp()
    continueAfterFailure = true
  }

  func testRunAgent() throws {
    let env = ProcessInfo.processInfo.environment
    let config: AgentConfig
    do {
      config = try AgentConfig.parse(env)
    } catch {
      print(AgentConfig.failedLine("\(error)", token: env["PRISM_TOKEN"]))
      XCTFail("Prism runner did not start: \(error)")
      return
    }

    // Private XCTest API (R1): quiescence waits off and synthesised taps, each with a public
    // fallback when the private classes are missing.
    let swizzled = config.privateApi ? PrismDisableQuiescenceWaits() : []
    let synthesis = config.privateApi && PrismCanSynthesizeEvents()
    let backend = XCTestBackend(synthesizeTaps: synthesis, tapHoldMs: config.tapHoldMs)
    backend.primeScreenSize()
    let dispatcher = Dispatcher(
      backend: backend, executor: MainQueueExecutor(),
      capabilities: swizzled.isEmpty ? [] : ["idle.noImplicit"],
      diagnostics: [
        "privateApi": config.privateApi,
        "quiescenceSwizzled": swizzled,
        "tap": synthesis ? "synthesized" : "XCUICoordinate.tap",
        // Type encodings of the private methods, and whether they matched (R1).
        "privateSignatures": PrismCheckedSignatures(),
        // Input for replacing the provisional hit test (docs/design/ios-runner.md): which
        // point-based accessibility queries this Xcode's private classes offer. Names only.
        "privateSelectors": config.privateApi
          ? PrismPrivateSelectors(
            [
              "XCAXClient_iOS", "XCUIDevice", "XCUIApplication", "XCUIElement",
              "XCElementSnapshot", "XCAccessibilityElement", "XCUIApplicationProcess",
            ], ["atPoint", "hitTest", "elementAt", "AtPosition"]) : [:],
      ])
    let agent = Agent(config: config, dispatcher: dispatcher)
    do {
      try agent.start()
    } catch {
      print(AgentConfig.failedLine("\(error)", token: config.token))
      XCTFail("Prism runner could not bind its port: \(error)")
      return
    }
    print(AgentConfig.readyLine(port: agent.port, instanceId: dispatcher.instanceId))
    fflush(stdout)

    // XCTest requires its calls on the main thread (§4.2): commands arrive on the main queue,
    // which this loop drains.
    while agent.stopReason == nil {
      _ = RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.25))
    }
    print("Prism agent stopped: \(agent.stopReason ?? "unknown")")
  }
}
