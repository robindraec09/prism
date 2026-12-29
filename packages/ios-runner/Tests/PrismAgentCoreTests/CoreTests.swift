import XCTest

@testable import PrismAgentCore

final class ProtocolTests: XCTestCase {
  func testVersionParsing() {
    XCTAssertEqual(ProtoVersion("1.0"), ProtoVersion(major: 1, minor: 0))
    XCTAssertEqual(ProtoVersion("2.13"), ProtoVersion(major: 2, minor: 13))
    for bad in ["1", "1.0.0", "", "a.b", "01.0", "1.-1", " 1.0"] {
      XCTAssertNil(ProtoVersion(bad), bad)
    }
  }

  func testNegotiation() {
    let v10 = ProtoVersion(major: 1, minor: 0)
    let v13 = ProtoVersion(major: 1, minor: 3)
    XCTAssertEqual(negotiate(hostMin: v10, hostMax: v13), v10)
    XCTAssertNil(negotiate(hostMin: v13, hostMax: v13))
    XCTAssertNil(negotiate(hostMin: ProtoVersion(major: 2, minor: 0), hostMax: ProtoVersion(major: 2, minor: 1)))
  }

  func testInstanceIds() {
    for _ in 0..<50 { XCTAssertTrue(InstanceId.isValid(InstanceId.generate())) }
    XCTAssertFalse(InstanceId.isValid("ABCDEFGH"))
    XCTAssertFalse(InstanceId.isValid("abc"))
  }

  func testParamsNameTheParameter() throws {
    let p = Params(["n": 1.5, "b": 1, "s": "x", "o": ["k": true]])
    XCTAssertThrowsError(try p.int("n")) { e in
      XCTAssertEqual((e as? ProtocolError)?.details?["param"] as? String, "n")
    }
    // JSON 1 is a number, not a boolean.
    XCTAssertThrowsError(try p.bool("b"))
    XCTAssertEqual(try p.object("o")?.bool("k"), true)
    XCTAssertThrowsError(try p.object("o")?.string("k")) { e in
      XCTAssertEqual((e as? ProtocolError)?.details?["param"] as? String, "o.k")
    }
    XCTAssertThrowsError(try p.oneOf("s", ["a", "b"])) { e in
      XCTAssertEqual((e as? ProtocolError)?.code, "invalid-request")
    }
    XCTAssertNil(try p.string("missing"))
  }

  func testTextNormalisation() {
    XCTAssertEqual(normaliseText("  Sign\u{00A0}\u{00A0}in \u{200B}\n"), "Sign in")
    XCTAssertEqual(normaliseText("e\u{0301}"), "\u{00E9}")
    XCTAssertEqual(normaliseText("\u{FEFF}"), "")
  }

  func testConfig() throws {
    let token = String(repeating: "a", count: 43)
    let c = try AgentConfig.parse(["PRISM_TOKEN": token, "PRISM_PORT": "8100"])
    XCTAssertEqual(c.port, 8100)
    XCTAssertTrue(c.privateApi)
    XCTAssertEqual(c.idleTimeoutMs, AgentConfig.defaultIdleTimeoutMs)
    XCTAssertFalse(try AgentConfig.parse(["PRISM_TOKEN": token, "PRISM_PRIVATE_API": "off"]).privateApi)
    XCTAssertThrowsError(try AgentConfig.parse(["PRISM_TOKEN": token, "PRISM_PRIVATE_API": "yes"]))
    XCTAssertEqual(c.tapHoldMs, 50)
    XCTAssertEqual(try AgentConfig.parse(["PRISM_TOKEN": token, "PRISM_TAP_HOLD_MS": "0"]).tapHoldMs, 0)
    XCTAssertThrowsError(try AgentConfig.parse(["PRISM_TOKEN": token, "PRISM_TAP_HOLD_MS": "-1"]))
    XCTAssertThrowsError(try AgentConfig.parse(["PRISM_TOKEN": "short"]))
    XCTAssertThrowsError(try AgentConfig.parse(["PRISM_TOKEN": token, "PRISM_PORT": "70000"]))
    XCTAssertThrowsError(try AgentConfig.parse(["PRISM_TOKEN": token, "PRISM_IDLE_TIMEOUT_MS": "0"]))
    XCTAssertEqual(
      AgentConfig.readyLine(port: 8100, instanceId: "k7q2xm4p"),
      "PRISM_AGENT_READY port=8100 instance=k7q2xm4p protocol=1.0.0")
    XCTAssertEqual(
      AgentConfig.failedLine("bad \(token)", token: token), "PRISM_AGENT_FAILED bad ***")
  }
}

final class HttpTests: XCTestCase {
  func testParseHead() throws {
    let head = Data("POST /v1/command?x=1 HTTP/1.1\r\nHost: 127.0.0.1:8100\r\nContent-Length: 12".utf8)
    let p = try XCTUnwrap(HttpParser.parseHead(head))
    XCTAssertEqual(p.method, "POST")
    XCTAssertEqual(p.path, "/v1/command")
    XCTAssertEqual(p.headers["host"], "127.0.0.1:8100")
    XCTAssertEqual(HttpParser.contentLength(p.headers), 12)
    XCTAssertNil(HttpParser.parseHead(Data("GARBAGE".utf8)))
    XCTAssertNil(HttpParser.parseHead(Data("GET / HTTP/1.1\r\nHost: a\r\nHost: b".utf8)))
    XCTAssertNil(
      HttpParser.parseHead(Data("GET / HTTP/1.1\r\nAuthorization: x\r\nauthorization: y".utf8)))
    XCTAssertNotNil(HttpParser.parseHead(Data("GET / HTTP/1.1\r\nAccept: a\r\nAccept: b".utf8)))
    XCTAssertNil(HttpParser.contentLength(["content-length": "-1"]))
  }

  func testHostCheck() {
    for ok in ["127.0.0.1", "127.0.0.1:52817", "localhost:1", "LOCALHOST", "[::1]", "[::1]:8100"] {
      XCTAssertTrue(Security.hostAllowed(ok), ok)
    }
    for bad in [nil, "", "evil.com", "127.0.0.1.evil.com", "[::2]", "0.0.0.0:8100", "[::1"] {
      XCTAssertFalse(Security.hostAllowed(bad), bad ?? "nil")
    }
  }

  func testTokenAndOrder() {
    let t = String(repeating: "t", count: 43)
    XCTAssertTrue(Security.tokenMatches("Bearer \(t)", expected: t))
    XCTAssertFalse(Security.tokenMatches("Bearer \(t)x", expected: t))
    XCTAssertFalse(Security.tokenMatches("Bearer ", expected: t))
    XCTAssertFalse(Security.tokenMatches(t, expected: t))
    XCTAssertFalse(Security.tokenMatches(nil, expected: t))
    let good = ["host": "127.0.0.1:1", "authorization": "Bearer \(t)"]
    XCTAssertNil(Security.check(good, token: t))
    var origin = good
    origin["origin"] = "http://x"
    XCTAssertEqual(Security.check(origin, token: t)?.status, 403)
    var host = good
    host["host"] = "evil.com"
    XCTAssertEqual(Security.check(host, token: t)?.status, 403)
    XCTAssertEqual(Security.check(["host": "localhost"], token: t)?.status, 401)
  }
}

final class TreeTests: XCTestCase {
  let screen = ScreenInfo(width: 393, height: 852, scale: 3, rotation: 0)

  func sample() -> ElementInfo {
    let r = { (x: Double, y: Double, w: Double, h: Double) in Rect(x: x, y: y, width: w, height: h) }
    return ElementInfo(
      elementType: ElementType.application, label: "Shop", frame: r(0, 0, 393, 852),
      children: [
        ElementInfo(
          elementType: ElementType.window, frame: r(0, 0, 393, 852),
          children: [
            ElementInfo(
              elementType: ElementType.switch, identifier: "rememberMe", label: "Remember me",
              value: "1", frame: r(24, 440, 345, 31)),
            ElementInfo(
              elementType: ElementType.secureTextField, label: "Password", value: "••••",
              frame: r(24, 380, 345, 40)),
            ElementInfo(
              elementType: ElementType.button, identifier: "signInButton", label: "Sign in",
              frame: r(24, 500, 345, 50),
              children: [
                ElementInfo(elementType: ElementType.staticText, label: " Sign\u{00A0}in ", frame: r(160, 514, 73, 22))
              ]),
            ElementInfo(
              elementType: ElementType.tabBar, frame: r(0, 769, 393, 83),
              children: [
                ElementInfo(elementType: ElementType.button, label: "Home", frame: r(0, 769, 196, 49), selected: true)
              ]),
            ElementInfo(
              elementType: ElementType.table, frame: r(0, 100, 393, 200),
              children: [ElementInfo(elementType: 1, label: "Row", frame: r(0, 100, 393, 44))]),
            ElementInfo(
              elementType: ElementType.webView, frame: r(0, 300, 393, 50),
              children: [ElementInfo(elementType: ElementType.link, label: "Docs", frame: r(0, 300, 50, 20))]),
            ElementInfo(elementType: 1, frame: r(0, 2000, 10, 0)),
          ]),
      ])
  }

  func flatten(_ n: JSONObject) -> [JSONObject] {
    [n] + ((n["children"] as? [JSONObject]) ?? []).flatMap { flatten($0) }
  }

  func byId(_ nodes: [JSONObject], testId: String) -> JSONObject? {
    nodes.first { ($0["testId"] as? String) == testId }
  }

  func testShapeOrderAndFields() throws {
    var b = TreeBuilder(screen: screen, options: TreeOptions())
    let root = b.build(app: sample())
    let nodes = flatten(root)
    XCTAssertEqual(b.nodeCount, nodes.count)
    XCTAssertFalse(b.truncated)
    XCTAssertEqual(nodes.map { $0["id"] as? String }, (0..<nodes.count).map { "n\($0)" })
    XCTAssertEqual(root["role"] as? String, "screen")
    XCTAssertEqual(nodes[1]["role"] as? String, "application")
    XCTAssertEqual((nodes[1]["raw"] as? JSONObject)?["source"] as? String, "app")
    // Snapshot order is kept (the hit test of §9.2 depends on it).
    XCTAssertEqual(
      nodes.compactMap { $0["nativeType"] as? String }.dropFirst(3).prefix(3),
      ["XCUIElementTypeSwitch", "XCUIElementTypeSecureTextField", "XCUIElementTypeButton"])

    let sw = try XCTUnwrap(byId(nodes, testId: "rememberMe"))
    XCTAssertEqual(sw["role"] as? String, "switch")
    XCTAssertEqual(sw["checked"] as? Bool, true)
    XCTAssertTrue(sw["value"] is NSNull)

    let pw = try XCTUnwrap(nodes.first { $0["password"] as? Bool == true })
    XCTAssertTrue(pw["value"] is NSNull)
    XCTAssertNil((pw["raw"] as? JSONObject)?["value"])
    XCTAssertEqual((pw["raw"] as? JSONObject)?["label"] as? String, "Password")

    let button = try XCTUnwrap(byId(nodes, testId: "signInButton"))
    XCTAssertEqual(button["text"] as? String, "Sign in")
    let text = try XCTUnwrap((button["children"] as? [JSONObject])?.first)
    XCTAssertEqual(text["role"] as? String, "text")
    XCTAssertEqual(text["text"] as? String, "Sign in")
    XCTAssertEqual(text["name"] as? String, " Sign\u{00A0}in ")

    let tab = try XCTUnwrap(nodes.first { $0["name"] as? String == "Home" })
    XCTAssertEqual(tab["role"] as? String, "tab")
    XCTAssertEqual(tab["selected"] as? Bool, true)
    XCTAssertEqual(nodes.first { $0["name"] as? String == "Row" }?["role"] as? String, "listitem")

    let web = try XCTUnwrap(nodes.first { $0["role"] as? String == "webview" })
    XCTAssertEqual((web["children"] as? [JSONObject])?.count, 0)
    XCTAssertEqual((web["raw"] as? JSONObject)?["webContentPruned"] as? Bool, true)

    let hidden = try XCTUnwrap(nodes.last)
    XCTAssertEqual(hidden["visible"] as? Bool, false)
    XCTAssertEqual(hidden["onScreen"] as? Bool, false)
    XCTAssertTrue(JSONSerialization.isValidJSONObject(root))
  }

  func testWebContentIncludedAndFlags() throws {
    var b = TreeBuilder(screen: screen, options: TreeOptions(pruneWebContent: false))
    let nodes = flatten(b.build(app: sample()))
    let link = try XCTUnwrap(nodes.first { $0["role"] as? String == "link" })
    XCTAssertEqual(link["webContent"] as? Bool, true)
    XCTAssertEqual(link["context"] as? String, "native")
  }

  func testLimits() {
    var b = TreeBuilder(screen: screen, options: TreeOptions(maxNodes: 4))
    let nodes = flatten(b.build(app: sample()))
    XCTAssertEqual(nodes.count, 4)
    XCTAssertTrue(b.truncated)

    var d = TreeBuilder(screen: screen, options: TreeOptions(maxDepth: 2))
    let shallow = flatten(d.build(app: sample()))
    XCTAssertEqual(shallow.count, 3)
    XCTAssertTrue(d.truncated)

    var v = TreeBuilder(screen: screen, options: TreeOptions(visibleOnly: true))
    let visible = flatten(v.build(app: sample()))
    XCTAssertTrue(visible.allSatisfy { $0["visible"] as? Bool == true })

    var noRaw = TreeBuilder(screen: screen, options: TreeOptions(includeRaw: false))
    XCTAssertTrue(flatten(noRaw.build(app: sample())).allSatisfy { $0["raw"] == nil })
  }

  func testOrientationGeometry() {
    XCTAssertEqual(rotationFor(interfaceOrientation: 1), 0)
    XCTAssertEqual(rotationFor(interfaceOrientation: 3), 90)
    XCTAssertEqual(rotationFor(interfaceOrientation: 4), 270)
    XCTAssertEqual(rotationFor(interfaceOrientation: 2), 180)
    // Measured on iOS 26.5 (landscapeRight): device (61, 726) is drawn at interface (726, 341).
    let d = interfaceToDevicePoint(x: 726, y: 341, interfaceOrientation: 3, width: 874, height: 402)
    XCTAssertEqual(d.x, 61)
    XCTAssertEqual(d.y, 726)
    let p = interfaceToDevicePoint(x: 10, y: 20, interfaceOrientation: 1, width: 402, height: 874)
    XCTAssertEqual(p.x, 10)
    XCTAssertEqual(p.y, 20)
    let l = interfaceToDevicePoint(x: 100, y: 50, interfaceOrientation: 4, width: 874, height: 402)
    XCTAssertEqual(l.x, 50)
    XCTAssertEqual(l.y, 774)
    let u = interfaceToDevicePoint(x: 2, y: 4, interfaceOrientation: 2, width: 402, height: 874)
    XCTAssertEqual(u.x, 400)
    XCTAssertEqual(u.y, 870)
  }

  func testNativeTypeNames() {
    XCTAssertEqual(ElementType.names.count, 83)
    XCTAssertEqual(ElementType.nativeType(9), "XCUIElementTypeButton")
    XCTAssertEqual(ElementType.nativeType(48), "XCUIElementTypeStaticText")
    XCTAssertEqual(ElementType.nativeType(75), "XCUIElementTypeCell")
    XCTAssertEqual(ElementType.nativeType(82), "XCUIElementTypeStatusItem")
    XCTAssertEqual(ElementType.nativeType(500), "XCUIElementTypeUnknown500")
  }
}
