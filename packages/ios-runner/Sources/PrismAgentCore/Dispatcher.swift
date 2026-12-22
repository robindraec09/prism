// Command dispatch (docs/design/protocol.md §4.1, §4.2, §6, §7). Runs on server threads; XCTest
// work goes through the single executor (the main thread in the runner, §4.2).

import Foundation

/// What a captured tree needs from the platform.
public struct CapturedTree {
  public var app: ElementInfo
  public var screen: ScreenInfo
  /// `raw.source` of the application node: `app`, or `springboard` when no app is set.
  public var source: String

  public init(app: ElementInfo, screen: ScreenInfo, source: String) {
    self.app = app
    self.screen = screen
    self.source = source
  }
}

/// The XCTest boundary. Every method is called on the executor.
public protocol AgentBackend: AnyObject {
  /// `device.info` without `serial`/`udid`, which the host fills (§7.1).
  func deviceInfo() throws -> JSONObject
  /// Launches (or relaunches) the app and makes it the session's target. Returns the launch time.
  func launchApp(id: String, args: [String], env: [String: String]) throws -> Double
  /// Forgets the session's app; the target becomes springboard.
  func resetTarget()
  /// One app snapshot (§7.2), converted.
  func capture() throws -> CapturedTree
  /// Taps a point in screen DIP (§2.6) and returns once the touch is up (§9.1 guarantee 3).
  func tap(x: Double, y: Double) throws
  /// Spike diagnostics of the last tap, returned as `debug` in the tap result.
  var lastTapDebug: JSONObject { get }
}

extension AgentBackend {
  public var lastTapDebug: JSONObject { [:] }
}

/// Runs work one item at a time.
public protocol Executor {
  func submit(_ work: @escaping () -> Void)
}

/// The executor of the real runner: the main queue, drained by the test's main run loop.
public struct MainQueueExecutor: Executor {
  public init() {}
  public func submit(_ work: @escaping () -> Void) { DispatchQueue.main.async(execute: work) }
}

/// A serial background queue, for tests.
public final class SerialQueueExecutor: Executor {
  private let queue = DispatchQueue(label: "prism.executor")
  public init() {}
  public func submit(_ work: @escaping () -> Void) { queue.async(execute: work) }
}

public final class Dispatcher {
  /// Commands of protocol 1.0 that this spike does not implement: they answer `unsupported`.
  public static let knownCommands: Set<String> = [
    "hello", "session.start", "session.stop", "device.info", "tree.get", "action.tap",
    "screen.screenshot", "element.find", "element.scrollIntoView", "element.hitTest",
    "action.doubleTap", "action.longPress", "action.type", "action.clear", "action.setValue",
    "action.swipe", "action.scroll", "action.drag", "action.pinch", "action.pressKey",
    "action.back", "action.home", "keyboard.state", "keyboard.hide", "idle.wait", "app.launch",
    "app.terminate", "app.state", "context.list", "alert.get", "alert.accept", "alert.dismiss",
    "metrics.start", "metrics.stop",
  ]
  /// Commands that do not change state: their `timeout` is retryable (§6.3).
  static let readOnly: Set<String> = [
    "tree.get", "element.find", "element.hitTest", "screen.screenshot", "device.info",
    "alert.get", "keyboard.state", "idle.wait", "hello",
  ]
  public static let defaultTimeoutMs = 10_000

  public let instanceId: String
  private let backend: AgentBackend
  private let executor: Executor
  private let capabilities: [String]
  private let diagnostics: JSONObject
  private let startedAt = Date()

  private let lock = NSLock()
  private var session: String?
  private var sessionCounter = 0
  private var snapshotCounter = 0
  /// Incremented whenever a session ends, so a command that outlives its session is `cancelled`.
  private var epoch = 0
  private var running: (id: String, cmd: String, since: Date)?
  private var lastRequest = Date()

  public init(
    backend: AgentBackend, executor: Executor, capabilities: [String] = [],
    diagnostics: JSONObject = [:], instanceId: String = InstanceId.generate()
  ) {
    self.backend = backend
    self.executor = executor
    self.capabilities = capabilities
    self.diagnostics = diagnostics
    self.instanceId = instanceId
  }

  /// Time since the last request, for the idle shutdown (§11 rule 6).
  public var idleForMs: Double {
    lock.lock()
    defer { lock.unlock() }
    return Date().timeIntervalSince(lastRequest) * 1000
  }

  // MARK: HTTP routing

  public func route(_ req: HttpRequest) -> HttpResponse {
    lock.lock()
    lastRequest = Date()
    lock.unlock()
    switch (req.method, req.path) {
    case ("GET", "/version"): return .json(versionBody())
    case ("GET", "/v1/health"): return .json(healthBody())
    case ("POST", "/v1/command"): return .json(handleCommand(req.body))
    case (_, "/version"), (_, "/v1/health"), (_, "/v1/command"): return .empty(405)
    default: return .empty(404)
    }
  }

  public func versionBody() -> JSONObject {
    [
      "protocol": ["min": AgentProtocol.min.description, "max": AgentProtocol.max.description],
      "agent": [
        "name": AgentProtocol.agentName, "version": AgentProtocol.agentVersion,
        "instanceId": instanceId,
      ],
    ]
  }

  public func healthBody() -> JSONObject {
    lock.lock()
    defer { lock.unlock() }
    var running: Any = NSNull()
    if let r = self.running {
      running = ["id": r.id, "cmd": r.cmd, "forMs": Int(Date().timeIntervalSince(r.since) * 1000)]
    }
    return [
      "ok": true, "instanceId": instanceId,
      "uptimeMs": Int(Date().timeIntervalSince(startedAt) * 1000),
      "session": orNull(session), "running": running,
    ]
  }

  // MARK: Envelope

  public func handleCommand(_ body: Data) -> JSONObject {
    let started = Date()
    var v = AgentProtocol.max.description
    var id = ""
    func respond(_ outcome: Result<JSONObject, ProtocolError>) -> JSONObject {
      var r: JSONObject = [
        "v": v, "id": id,
        "timing": ["startedAt": Clock.iso(started), "durationMs": Clock.ms(since: started)],
      ]
      switch outcome {
      case .success(let result):
        r["ok"] = true
        r["result"] = result
      case .failure(let error):
        r["ok"] = false
        r["error"] = error.json
      }
      return r
    }
    do {
      let env = try Json.parseObject(body)
      if let s = env["id"] as? String { id = s }
      if let s = env["v"] as? String, ProtoVersion(s) != nil { v = s }
      guard env["id"] is String, !id.isEmpty else {
        throw ProtocolError.invalidRequest("The request needs a non-empty string \"id\".", param: "id")
      }
      guard let vs = env["v"] as? String, ProtoVersion(vs) != nil else {
        throw ProtocolError.invalidRequest(
          "The request needs \"v\" as MAJOR.MINOR, for example \"1.0\".", param: "v")
      }
      guard let cmd = env["cmd"] as? String, !cmd.isEmpty else {
        throw ProtocolError.invalidRequest("The request needs a string \"cmd\".", param: "cmd")
      }
      guard let paramsObj = env["params"] as? JSONObject else {
        throw ProtocolError.invalidRequest("The request needs \"params\" as an object.", param: "params")
      }
      var timeoutMs = Dispatcher.defaultTimeoutMs
      if let t = env["timeoutMs"], !(t is NSNull) {
        guard let n = t as? NSNumber, !isJSONBool(n), n.doubleValue >= 1,
          n.doubleValue <= 600_000, n.doubleValue.rounded() == n.doubleValue
        else {
          throw ProtocolError.invalidRequest(
            "timeoutMs must be an integer from 1 to 600000.", param: "timeoutMs")
        }
        timeoutMs = n.intValue
      }
      let sessionId = env["session"] as? String
      let result = try dispatch(
        cmd: cmd, params: Params(paramsObj), session: sessionId, requestId: id,
        timeoutMs: timeoutMs)
      return respond(.success(result))
    } catch let e as ProtocolError {
      return respond(.failure(e))
    } catch {
      return respond(.failure(ProtocolError.internalError(error)))
    }
  }

  private func dispatch(
    cmd: String, params: Params, session: String?, requestId: String, timeoutMs: Int
  ) throws -> JSONObject {
    guard Dispatcher.knownCommands.contains(cmd) else {
      throw ProtocolError(
        code: "unknown-command",
        message: "\(cmd) is not a command of protocol 1.0. Check the host and runner versions.",
        retryable: false, details: ["cmd": cmd])
    }
    if !["hello", "session.start", "device.info"].contains(cmd) {
      try requireSession(session)
    }
    switch cmd {
    case "hello":
      let selected = try negotiateHello(params)
      let device = try onExecutor(requestId, cmd, timeoutMs) { try self.backend.deviceInfo() }
      return [
        "protocol": [
          "selected": selected.description, "min": AgentProtocol.min.description,
          "max": AgentProtocol.max.description,
        ],
        "agent": [
          "name": AgentProtocol.agentName, "version": AgentProtocol.agentVersion,
          "platform": "ios", "instanceId": instanceId,
        ],
        "capabilities": capabilities,
        "device": device,
        // Not in the protocol: spike diagnostics (receivers ignore unknown fields, §5.2 rule 1).
        "diagnostics": diagnostics,
      ]
    case "device.info":
      return try onExecutor(requestId, cmd, timeoutMs) { try self.backend.deviceInfo() }
    case "session.start":
      return try sessionStart(params, requestId: requestId, timeoutMs: timeoutMs)
    case "session.stop":
      endSession()
      return [:]
    case "tree.get":
      return try treeGet(params, requestId: requestId, timeoutMs: timeoutMs)
    case "action.tap":
      return try tap(params, requestId: requestId, timeoutMs: timeoutMs)
    default:
      throw ProtocolError.unsupported(
        cmd, "\(cmd) is not implemented by the P0-10 iOS runner spike.")
    }
  }

  private func negotiateHello(_ params: Params) throws -> ProtoVersion {
    guard let range = try params.object("protocol") else {
      throw ProtocolError.invalidRequest("hello needs protocol { min, max }.", param: "protocol")
    }
    guard let minS = try range.string("min"), let hostMin = ProtoVersion(minS) else {
      throw ProtocolError.invalidRequest("protocol.min must be MAJOR.MINOR.", param: "protocol.min")
    }
    guard let maxS = try range.string("max"), let hostMax = ProtoVersion(maxS) else {
      throw ProtocolError.invalidRequest("protocol.max must be MAJOR.MINOR.", param: "protocol.max")
    }
    guard let selected = negotiate(hostMin: hostMin, hostMax: hostMax) else {
      throw ProtocolError(
        code: "version-mismatch",
        message:
          "The host speaks protocol \(hostMin)–\(hostMax), this runner \(AgentProtocol.min)–\(AgentProtocol.max). Reinstall the runner bundled with the host.",
        retryable: false,
        details: [
          "expected": ["min": hostMin.description, "max": hostMax.description],
          "actual": [
            "min": AgentProtocol.min.description, "max": AgentProtocol.max.description,
          ],
        ])
    }
    return selected
  }

  // MARK: Sessions

  private func requireSession(_ id: String?) throws {
    lock.lock()
    let current = session
    lock.unlock()
    guard let id = id, id == current else {
      throw ProtocolError(
        code: "session-not-found",
        message:
          "Session \(id ?? "(none)") is not active on runner \(instanceId). Start a new session.",
        retryable: false, details: ["session": orNull(id), "instanceId": instanceId])
    }
  }

  private func endSession() {
    lock.lock()
    session = nil
    epoch += 1
    lock.unlock()
  }

  private func sessionStart(_ params: Params, requestId: String, timeoutMs: Int) throws
    -> JSONObject
  {
    let replace = try params.bool("replace") ?? false
    let app = try params.object("app")
    let appId = try app?.string("id")
    if app != nil && (appId ?? "").isEmpty {
      throw ProtocolError.invalidRequest("app.id must be a bundle identifier.", param: "app.id")
    }
    let args = try app?.stringArray("args") ?? []
    let env = try app?.stringMap("env") ?? [:]
    if try app?.string("activity") != nil {
      throw ProtocolError.invalidRequest("app.activity is Android only.", param: "app.activity")
    }
    lock.lock()
    if let active = session, !replace {
      lock.unlock()
      throw ProtocolError(
        code: "session-active",
        message: "Session \(active) is already active. Stop it, or send replace: true.",
        retryable: false, details: ["session": active])
    }
    if session != nil {
      session = nil
      epoch += 1
    }
    lock.unlock()

    var launchMs: Any = NSNull()
    if let appId = appId {
      launchMs = try onExecutor(requestId, "session.start", timeoutMs) {
        try self.backend.launchApp(id: appId, args: args, env: env)
      }
    } else {
      try onExecutor(requestId, "session.start", timeoutMs) { self.backend.resetTarget() }
    }
    lock.lock()
    sessionCounter += 1
    let id = "\(instanceId).sess-\(sessionCounter)"
    session = id
    lock.unlock()
    // `launchMs` is not in the 1.0 result; receivers ignore it (§5.2 rule 1).
    return ["session": id, "launchMs": launchMs]
  }

  // MARK: Executor

  /// Runs `work` on the executor: `busy` if it is occupied, `timeout` after `timeoutMs`,
  /// `cancelled` if the session ended meanwhile (§4.2, §6.3).
  private func onExecutor<T>(
    _ requestId: String, _ cmd: String, _ timeoutMs: Int, _ work: @escaping () throws -> T
  ) throws -> T {
    lock.lock()
    if let r = running {
      lock.unlock()
      let forMs = Int(Date().timeIntervalSince(r.since) * 1000)
      throw ProtocolError(
        code: "busy",
        message:
          "The runner is still executing \(r.cmd) (\(r.id), \(forMs) ms). Poll /v1/health until running is null, then retry.",
        retryable: true,
        details: ["runningId": r.id, "runningCmd": r.cmd, "runningForMs": forMs])
    }
    running = (requestId, cmd, Date())
    let startEpoch = epoch
    lock.unlock()

    let done = DispatchSemaphore(value: 0)
    let box = ResultBox<T>()
    executor.submit {
      let r: Result<T, Error>
      do { r = .success(try work()) } catch { r = .failure(error) }
      self.lock.lock()
      box.result = r
      self.running = nil
      self.lock.unlock()
      done.signal()
    }
    if done.wait(timeout: .now() + .milliseconds(timeoutMs)) == .timedOut {
      throw ProtocolError(
        code: "timeout",
        message:
          "\(cmd) did not finish within \(timeoutMs) ms. XCTest calls cannot be interrupted; the runner stays busy until it returns.",
        retryable: Dispatcher.readOnly.contains(cmd), details: ["timeoutMs": timeoutMs])
    }
    lock.lock()
    let result = box.result
    let cancelled = epoch != startEpoch
    lock.unlock()
    if cancelled && cmd != "session.start" {
      throw ProtocolError(
        code: "cancelled", message: "\(cmd) was cancelled because its session stopped.",
        retryable: false)
    }
    guard let r = result else { throw ProtocolError.internalError(DispatcherBug.noResult) }
    switch r {
    case .success(let v): return v
    case .failure(let e as ProtocolError): throw e
    case .failure(let e): throw ProtocolError.internalError(e)
    }
  }

  // MARK: Commands

  private func treeGet(_ params: Params, requestId: String, timeoutMs: Int) throws -> JSONObject {
    for unsupported in ["root", "since"] where params.has(unsupported) {
      throw ProtocolError.unsupported(
        "tree.get.\(unsupported)", "tree.get \(unsupported) is not implemented by the spike.")
    }
    if try params.oneOf("delivery", ["inline", "artifact"]) == "artifact" {
      throw ProtocolError.unsupported(
        "tree.get.delivery", "tree.get delivery \"artifact\" is not implemented by the spike.")
    }
    var options = TreeOptions()
    options.maxDepth = try params.int("maxDepth", min: 0, max: 10_000)
    options.maxNodes = try params.int("maxNodes", min: 1, max: 1_000_000) ?? 5000
    options.visibleOnly = try params.object("filter")?.bool("visibleOnly") ?? false
    options.includeRaw = try params.object("include")?.bool("raw") ?? true
    options.pruneWebContent =
      (try params.oneOf("webContent", ["prune", "include"]) ?? "prune") == "prune"
    let settle = try params.object("settle")
    _ = try settle?.int("maxWaitMs", min: 0, max: 600_000)
    _ = try settle?.int("quietMs", min: 0, max: 600_000)

    let started = Date()
    let captured = try onExecutor(requestId, "tree.get", timeoutMs) { try self.backend.capture() }
    let captureMs = Clock.ms(since: started)
    var builder = TreeBuilder(screen: captured.screen, options: options, source: captured.source)
    let root = builder.build(app: captured.app)
    lock.lock()
    snapshotCounter += 1
    let snapshotId = "\(instanceId).s-\(snapshotCounter)"
    lock.unlock()
    var result: JSONObject = [
      "snapshotId": snapshotId, "capturedAt": Clock.iso(started), "platform": "ios",
      "screen": captured.screen.json, "root": root, "nodeCount": builder.nodeCount,
      "truncated": builder.truncated,
      // Not in the protocol: time spent in XCTest's snapshot on the executor.
      "captureMs": captureMs,
    ]
    if settle != nil {
      // No idle signal in the spike (`idle.signal` is not advertised, §5.4).
      result["idle"] = ["settled": false, "waitedMs": 0]
    }
    return result
  }

  private func tap(_ params: Params, requestId: String, timeoutMs: Int) throws -> JSONObject {
    guard let target = try params.object("target") else {
      throw ProtocolError.invalidRequest("action.tap needs a target.", param: "target")
    }
    if target.has("node") || target.has("locator") {
      throw ProtocolError.unsupported(
        "action.tap.target", "The spike taps point targets only; node and locator targets need P0-05.")
    }
    guard let point = try target.object("point"),
      let x = try point.number("x"), let y = try point.number("y")
    else {
      throw ProtocolError.invalidRequest(
        "action.tap needs target.point { x, y } in DIP.", param: "target.point")
    }
    if let checks = try params.object("checks"), checks.has("within") {
      throw ProtocolError.unsupported(
        "checks.within", "checks.within needs node references, which the spike does not have.")
    }
    let started = Date()
    let debug = try onExecutor(requestId, "action.tap", timeoutMs) { () throws -> JSONObject in
      try self.backend.tap(x: x, y: y)
      return self.backend.lastTapDebug
    }
    // `debug` is not in the protocol: spike diagnostics (receivers ignore it, §5.2 rule 1).
    return ["at": ["x": x, "y": y], "durationMs": Clock.ms(since: started), "debug": debug]
  }
}

private final class ResultBox<T> {
  var result: Result<T, Error>?
}

private enum DispatcherBug: Error { case noResult }
