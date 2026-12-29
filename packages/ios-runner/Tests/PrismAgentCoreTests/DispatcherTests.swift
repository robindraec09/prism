import Foundation
import XCTest

@testable import PrismAgentCore

#if canImport(Darwin)
  import Darwin
#endif

final class FakeBackend: AgentBackend {
  var launched: [(String, [String])] = []
  var taps: [(Double, Double)] = []
  var captureDelay: TimeInterval = 0
  var target = "springboard"

  func deviceInfo() throws -> JSONObject {
    ["platform": "ios", "osVersion": "17.5", "model": "iPhone15,4", "emulator": true]
  }

  func launchApp(id: String, args: [String], env: [String: String]) throws -> Double {
    launched.append((id, args))
    target = "app"
    return 12.5
  }

  func resetTarget() { target = "springboard" }

  func capture() throws -> CapturedTree {
    if captureDelay > 0 { Thread.sleep(forTimeInterval: captureDelay) }
    return CapturedTree(
      app: ElementInfo(
        elementType: ElementType.application, label: "Fixture",
        frame: Rect(x: 0, y: 0, width: 393, height: 852),
        children: [
          ElementInfo(
            elementType: ElementType.button, identifier: "fixture.tapMe", label: "Tap me",
            frame: Rect(x: 16, y: 83, width: 160, height: 50))
        ]),
      screen: ScreenInfo(width: 393, height: 852, scale: 3, rotation: 0), source: target)
  }

  func tap(x: Double, y: Double) throws { taps.append((x, y)) }
}

final class DispatcherTests: XCTestCase {
  var backend: FakeBackend!
  var dispatcher: Dispatcher!
  var n = 0

  override func setUp() {
    super.setUp()
    backend = FakeBackend()
    dispatcher = Dispatcher(
      backend: backend, executor: SerialQueueExecutor(), capabilities: ["idle.noImplicit"],
      instanceId: "k7q2xm4p")
  }

  @discardableResult
  func send(
    _ cmd: String, _ params: JSONObject = [:], session: String? = nil, timeoutMs: Int? = nil,
    v: String = "1.0"
  ) -> JSONObject {
    n += 1
    var env: JSONObject = ["v": v, "id": "r-\(n)", "cmd": cmd, "params": params]
    if let s = session { env["session"] = s }
    if let t = timeoutMs { env["timeoutMs"] = t }
    let body = try! JSONSerialization.data(withJSONObject: env)
    let res = dispatcher.handleCommand(body)
    XCTAssertTrue(JSONSerialization.isValidJSONObject(res))
    XCTAssertEqual(res["id"] as? String, "r-\(n)")
    XCTAssertNotNil(res["timing"] as? JSONObject)
    return res
  }

  func errorCode(_ res: JSONObject) -> String? { (res["error"] as? JSONObject)?["code"] as? String }

  func result(_ res: JSONObject) -> JSONObject { (res["result"] as? JSONObject) ?? [:] }

  func startSession(_ params: JSONObject = [:]) -> String {
    let res = send("session.start", params)
    return result(res)["session"] as! String
  }

  func testHello() {
    let res = send(
      "hello",
      ["client": ["name": "test", "version": "0"], "protocol": ["min": "1.0", "max": "1.3"], "want": []])
    XCTAssertEqual(res["ok"] as? Bool, true)
    let r = result(res)
    XCTAssertEqual((r["protocol"] as? JSONObject)?["selected"] as? String, "1.0")
    XCTAssertEqual((r["agent"] as? JSONObject)?["instanceId"] as? String, "k7q2xm4p")
    XCTAssertEqual((r["agent"] as? JSONObject)?["platform"] as? String, "ios")
    XCTAssertEqual(r["capabilities"] as? [String], ["idle.noImplicit"])
    XCTAssertEqual((r["device"] as? JSONObject)?["platform"] as? String, "ios")
  }

  func testVersionMismatchAndBadEnvelope() {
    let res = send("hello", ["protocol": ["min": "2.0", "max": "2.1"]])
    XCTAssertEqual(errorCode(res), "version-mismatch")
    XCTAssertEqual(errorCode(send("hello", [:])), "invalid-request")
    XCTAssertEqual(errorCode(send("hello", ["protocol": ["min": "1.0", "max": "1.0"]], v: "1")), "invalid-request")

    let raw = dispatcher.handleCommand(Data("[1]".utf8))
    XCTAssertEqual(errorCode(raw), "invalid-request")
    XCTAssertEqual(raw["ok"] as? Bool, false)
  }

  func testSessions() {
    XCTAssertEqual(errorCode(send("tree.get", [:])), "session-not-found")
    let s = startSession()
    XCTAssertTrue(s.hasPrefix("k7q2xm4p.sess-"))
    XCTAssertEqual(errorCode(send("session.start", [:])), "session-active")
    let s2 = result(send("session.start", ["replace": true]))["session"] as? String
    XCTAssertNotEqual(s2, s)
    XCTAssertEqual(errorCode(send("tree.get", [:], session: s)), "session-not-found")
    XCTAssertEqual(send("session.stop", [:], session: s2)["ok"] as? Bool, true)
    XCTAssertEqual(errorCode(send("tree.get", [:], session: s2)), "session-not-found")
  }

  func testSessionStartLaunchesApp() {
    let res = send(
      "session.start", ["app": ["id": "io.prismtest.fixture", "args": ["-prismScenario", "navbar"]]])
    XCTAssertEqual(res["ok"] as? Bool, true)
    XCTAssertEqual(backend.launched.first?.0, "io.prismtest.fixture")
    XCTAssertEqual(backend.launched.first?.1, ["-prismScenario", "navbar"])
    XCTAssertEqual(result(res)["launchMs"] as? Double, 12.5)
    XCTAssertEqual(errorCode(send("session.start", ["app": ["id": ""], "replace": true])), "invalid-request")
  }

  func testUnknownAndUnsupported() {
    let s = startSession()
    XCTAssertEqual(errorCode(send("nope.nope", [:], session: s)), "unknown-command")
    let unsupported = send("element.find", [:], session: s)
    XCTAssertEqual(errorCode(unsupported), "unsupported")
    XCTAssertEqual(
      ((unsupported["error"] as? JSONObject)?["details"] as? JSONObject)?["feature"] as? String,
      "element.find")
    XCTAssertEqual(errorCode(send("tree.get", ["root": ["snapshotId": "x", "nodeId": "n1"]], session: s)), "unsupported")
    XCTAssertEqual(errorCode(send("tree.get", ["webContent": "drop"], session: s)), "invalid-request")
  }

  func testTreeGet() throws {
    let s = startSession(["app": ["id": "io.prismtest.fixture"]])
    let r1 = result(send("tree.get", [:], session: s))
    let r2 = result(send("tree.get", ["settle": ["maxWaitMs": 200, "quietMs": 50]], session: s))
    XCTAssertEqual(r1["snapshotId"] as? String, "k7q2xm4p.s-1")
    XCTAssertEqual(r2["snapshotId"] as? String, "k7q2xm4p.s-2")
    XCTAssertEqual(r1["platform"] as? String, "ios")
    XCTAssertEqual(r1["nodeCount"] as? Int, 3)
    XCTAssertNil(r1["idle"])
    XCTAssertEqual((r2["idle"] as? JSONObject)?["settled"] as? Bool, false)
    let root = try XCTUnwrap(r1["root"] as? JSONObject)
    let app = try XCTUnwrap((root["children"] as? [JSONObject])?.first)
    XCTAssertEqual((app["raw"] as? JSONObject)?["source"] as? String, "app")
  }

  func testTap() {
    let s = startSession()
    let res = send("action.tap", ["target": ["point": ["x": 96, "y": 108]]], session: s)
    XCTAssertEqual(res["ok"] as? Bool, true)
    XCTAssertEqual(backend.taps.count, 1)
    XCTAssertEqual(backend.taps.first?.0, 96)
    XCTAssertEqual(
      errorCode(send("action.tap", ["target": ["node": ["snapshotId": "a", "nodeId": "n1"]]], session: s)),
      "unsupported")
    XCTAssertEqual(errorCode(send("action.tap", ["target": ["point": ["x": "a"]]], session: s)), "invalid-request")
    XCTAssertEqual(errorCode(send("action.tap", [:], session: s)), "invalid-request")
  }

  func testTimeoutThenBusy() {
    let s = startSession()
    backend.captureDelay = 0.6
    let slow = send("tree.get", [:], session: s, timeoutMs: 100)
    XCTAssertEqual(errorCode(slow), "timeout")
    XCTAssertEqual((slow["error"] as? JSONObject)?["retryable"] as? Bool, true)
    let busy = send("tree.get", [:], session: s)
    XCTAssertEqual(errorCode(busy), "busy")
    XCTAssertEqual(((busy["error"] as? JSONObject)?["details"] as? JSONObject)?["runningCmd"] as? String, "tree.get")
    let health = dispatcher.healthBody()
    XCTAssertFalse(health["running"] is NSNull)
    Thread.sleep(forTimeInterval: 0.8)
    XCTAssertTrue(dispatcher.healthBody()["running"] is NSNull)
    backend.captureDelay = 0
    XCTAssertEqual(send("tree.get", [:], session: s)["ok"] as? Bool, true)
  }

  func testRoutes() {
    XCTAssertEqual(dispatcher.route(HttpRequest(method: "GET", path: "/version", headers: [:])).status, 200)
    XCTAssertEqual(dispatcher.route(HttpRequest(method: "GET", path: "/v2/command", headers: [:])).status, 404)
    XCTAssertEqual(dispatcher.route(HttpRequest(method: "GET", path: "/v1/command", headers: [:])).status, 405)
    let v = try? Json.parseObject(dispatcher.route(HttpRequest(method: "GET", path: "/version", headers: [:])).body)
    XCTAssertEqual(((v?["agent"] as? JSONObject)?["instanceId"]) as? String, "k7q2xm4p")
  }
}

/// The real server over a real socket, with raw requests (so tests control every header).
final class ServerTests: XCTestCase {
  let token = String(repeating: "k", count: 43)
  var agent: Agent!

  override func setUp() {
    super.setUp()
    let d = Dispatcher(backend: FakeBackend(), executor: SerialQueueExecutor(), instanceId: "abcdefgh")
    agent = Agent(
      config: AgentConfig(port: 0, token: token, idleTimeoutMs: 60_000, privateApi: true),
      dispatcher: d)
    XCTAssertNoThrow(try agent.start())
  }

  override func tearDown() {
    agent.stop("test done")
    super.tearDown()
  }

  /// Sends raw requests on one connection and returns the raw responses' status codes and bodies.
  func exchange(_ requests: [String]) throws -> [(Int, String)] {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    defer { close(fd) }
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = agent.port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let rc = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    XCTAssertEqual(rc, 0)
    var tv = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    var out: [(Int, String)] = []
    var pending = Data()
    var buf = [UInt8](repeating: 0, count: 65536)
    for r in requests {
      let bytes = Array(r.utf8)
      _ = bytes.withUnsafeBytes { send(fd, $0.baseAddress, bytes.count, 0) }
      // Read one response: head, then Content-Length bytes.
      while true {
        if let end = pending.range(of: Data("\r\n\r\n".utf8)) {
          let head = String(data: pending[pending.startIndex..<end.lowerBound], encoding: .utf8) ?? ""
          let status = Int(head.split(separator: " ")[1]) ?? 0
          let len =
            head.components(separatedBy: "\r\n").first { $0.lowercased().hasPrefix("content-length:") }
            .flatMap { Int($0.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) } ?? 0
          if pending.count - (end.upperBound - pending.startIndex) >= len {
            let bodyStart = end.upperBound
            let body = pending[bodyStart..<(bodyStart + len)]
            out.append((status, String(data: body, encoding: .utf8) ?? ""))
            pending = Data(pending[(bodyStart + len)...])
            break
          }
        }
        let n = recv(fd, &buf, buf.count, 0)
        if n <= 0 { return out }
        pending.append(contentsOf: buf[0..<n])
      }
    }
    return out
  }

  func get(_ path: String, headers: [String]) -> String {
    "GET \(path) HTTP/1.1\r\n" + headers.map { "\($0)\r\n" }.joined() + "\r\n"
  }

  func testSecurityAndKeepAlive() throws {
    let auth = "Authorization: Bearer \(token)"
    XCTAssertEqual(try exchange([get("/version", headers: ["Host: 127.0.0.1"])]).first?.0, 401)
    XCTAssertEqual(
      try exchange([get("/version", headers: ["Host: 127.0.0.1", auth, "Origin: http://x"])]).first?.0, 403)
    XCTAssertEqual(try exchange([get("/version", headers: ["Host: evil.com", auth])]).first?.0, 403)

    let body = #"{"v":"1.0","id":"r-1","cmd":"hello","params":{"protocol":{"min":"1.0","max":"1.0"}}}"#
    let post =
      "POST /v1/command HTTP/1.1\r\nHost: localhost:9\r\n\(auth)\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)"
    let res = try exchange([
      get("/version", headers: ["Host: 127.0.0.1:1234", auth]),
      get("/v1/health", headers: ["Host: [::1]:1", auth]),
      post,
    ])
    XCTAssertEqual(res.map { $0.0 }, [200, 200, 200])
    XCTAssertTrue(res[0].1.contains("\"instanceId\":\"abcdefgh\""))
    XCTAssertTrue(res[2].1.contains("\"ok\":true"))

    let big = "POST /v1/command HTTP/1.1\r\nHost: 127.0.0.1\r\n\(auth)\r\nContent-Length: 2000000\r\n\r\n"
    XCTAssertEqual(try exchange([big]).first?.0, 413)
    let chunked =
      "POST /v1/command HTTP/1.1\r\nHost: 127.0.0.1\r\n\(auth)\r\nTransfer-Encoding: chunked\r\n\r\n"
    XCTAssertEqual(try exchange([chunked]).first?.0, 400)
    let twoHosts = "GET /version HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: evil.com\r\n\(auth)\r\n\r\n"
    XCTAssertEqual(try exchange([twoHosts]).first?.0, 400)
  }
}
