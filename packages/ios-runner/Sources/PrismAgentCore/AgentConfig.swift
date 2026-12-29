// Runner configuration from the environment (docs/design/protocol.md §4.4, §11).
// xcodebuild forwards `TEST_RUNNER_<NAME>` variables to the runner as `<NAME>`.

import Foundation

public struct AgentConfig: Equatable {
  public static let defaultPort: UInt16 = 7100
  public static let defaultIdleTimeoutMs = 30 * 60 * 1000
  public static let minTokenLength = 32

  public var port: UInt16
  public var token: String
  public var idleTimeoutMs: Int
  /// Use private XCTest API (§9.1, R1): quiescence waits off and taps synthesised through the
  /// XCTest daemon. `PRISM_PRIVATE_API=off` uses public API only, for comparison runs.
  public var privateApi: Bool
  /// How long a synthesised tap holds the touch (`PRISM_TAP_HOLD_MS`, default 50 as on Android,
  /// §9.4). Spike setting, for measuring where tap time goes.
  public var tapHoldMs: Int

  public init(port: UInt16, token: String, idleTimeoutMs: Int, privateApi: Bool, tapHoldMs: Int = 50) {
    self.port = port
    self.token = token
    self.idleTimeoutMs = idleTimeoutMs
    self.privateApi = privateApi
    self.tapHoldMs = tapHoldMs
  }

  public enum ConfigError: Error, CustomStringConvertible, Equatable {
    case invalid(String)
    public var description: String {
      switch self { case .invalid(let s): return s }
    }
  }

  /// Reads `PRISM_TOKEN` (required, at least 32 characters), `PRISM_PORT` (default 7100; 0 picks
  /// a free port), `PRISM_IDLE_TIMEOUT_MS` (default 30 min) and `PRISM_PRIVATE_API`
  /// (`on` (default) or `off`). Error messages never contain the token.
  public static func parse(_ env: [String: String]) throws -> AgentConfig {
    guard let token = env["PRISM_TOKEN"], token.count >= minTokenLength else {
      throw ConfigError.invalid(
        "missing or short PRISM_TOKEN (set TEST_RUNNER_PRISM_TOKEN, at least \(minTokenLength) characters)"
      )
    }
    var port = defaultPort
    if let p = env["PRISM_PORT"], !p.isEmpty {
      guard let n = UInt16(p) else {
        throw ConfigError.invalid("PRISM_PORT must be a port number from 0 to 65535, got \(p)")
      }
      port = n
    }
    var idle = defaultIdleTimeoutMs
    if let s = env["PRISM_IDLE_TIMEOUT_MS"], !s.isEmpty {
      guard let n = Int(s), n > 0 else {
        throw ConfigError.invalid("PRISM_IDLE_TIMEOUT_MS must be a positive integer, got \(s)")
      }
      idle = n
    }
    let p = env["PRISM_PRIVATE_API"] ?? "on"
    guard p == "on" || p == "off" else {
      throw ConfigError.invalid("PRISM_PRIVATE_API must be on or off, got \(p)")
    }
    var hold = 50
    if let s = env["PRISM_TAP_HOLD_MS"], !s.isEmpty {
      guard let n = Int(s), n >= 0, n <= 1000 else {
        throw ConfigError.invalid("PRISM_TAP_HOLD_MS must be an integer from 0 to 1000, got \(s)")
      }
      hold = n
    }
    return AgentConfig(
      port: port, token: token, idleTimeoutMs: idle, privateApi: p == "on", tapHoldMs: hold)
  }

  /// The ready line (same shape as Android's, protocol.md §4.3 step 2).
  public static func readyLine(port: UInt16, instanceId: String) -> String {
    "PRISM_AGENT_READY port=\(port) instance=\(instanceId) protocol=\(AgentProtocol.full)"
  }

  /// The start-failure line. `reason` must not contain the token; it is masked defensively.
  public static func failedLine(_ reason: String, token: String?) -> String {
    var r = reason.replacingOccurrences(of: "\n", with: " ")
    if let t = token, !t.isEmpty { r = r.replacingOccurrences(of: t, with: "***") }
    if r.count > 300 { r = String(r.prefix(300)) }
    return "PRISM_AGENT_FAILED \(r)"
  }
}

/// Server plus dispatcher, with the idle shutdown (§11 rule 6).
public final class Agent {
  public let config: AgentConfig
  public let dispatcher: Dispatcher
  private var server: HttpServer?
  private let lock = NSLock()
  private var stopReasonValue: String?

  public init(config: AgentConfig, dispatcher: Dispatcher) {
    self.config = config
    self.dispatcher = dispatcher
  }

  public var port: UInt16 { server?.port ?? 0 }

  public func start() throws {
    let s = HttpServer(port: config.port, token: config.token) { [weak self] req in
      guard let self = self else { return .empty(500) }
      return self.dispatcher.route(req)
    }
    try s.start()
    server = s
  }

  /// `nil` while serving; the reason once stopped.
  public var stopReason: String? {
    lock.lock()
    defer { lock.unlock() }
    if stopReasonValue == nil && dispatcher.idleForMs > Double(config.idleTimeoutMs) {
      stopReasonValue = "no request for \(config.idleTimeoutMs) ms"
      server?.stop()
    }
    return stopReasonValue
  }

  public func stop(_ reason: String) {
    lock.lock()
    defer { lock.unlock() }
    if stopReasonValue == nil { stopReasonValue = reason }
    server?.stop()
  }
}
