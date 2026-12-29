// Minimal HTTP/1.1 subset for the agent transport (docs/design/protocol.md §4.1, §11).

import Foundation

public struct HttpRequest {
  public var method: String
  /// Path without the query string.
  public var path: String
  /// Header names in lower case.
  public var headers: [String: String]
  public var body: Data

  public init(method: String, path: String, headers: [String: String], body: Data = Data()) {
    self.method = method
    self.path = path
    self.headers = headers
    self.body = body
  }

  /// `Connection: close` was requested (HTTP/1.1 defaults to keep-alive).
  public var wantsClose: Bool { headers["connection"]?.lowercased() == "close" }
}

public struct HttpResponse {
  public var status: Int
  public var body: Data
  public var contentType: String?

  public init(status: Int, body: Data = Data(), contentType: String? = nil) {
    self.status = status
    self.body = body
    self.contentType = contentType
  }

  public static func json(_ obj: JSONObject, status: Int = 200) -> HttpResponse {
    HttpResponse(status: status, body: Json.encode(obj), contentType: "application/json")
  }

  public static func empty(_ status: Int) -> HttpResponse { HttpResponse(status: status) }

  static func reason(_ status: Int) -> String {
    switch status {
    case 200: return "OK"
    case 400: return "Bad Request"
    case 401: return "Unauthorized"
    case 403: return "Forbidden"
    case 404: return "Not Found"
    case 405: return "Method Not Allowed"
    case 413: return "Payload Too Large"
    case 431: return "Request Header Fields Too Large"
    default: return "Internal Server Error"
    }
  }

  /// Serialises the status line, headers and body.
  public func serialised(keepAlive: Bool) -> Data {
    var head = "HTTP/1.1 \(status) \(HttpResponse.reason(status))\r\n"
    if let ct = contentType { head += "Content-Type: \(ct); charset=utf-8\r\n" }
    head += "Content-Length: \(body.count)\r\n"
    head += keepAlive ? "Connection: keep-alive\r\nKeep-Alive: timeout=120\r\n" : "Connection: close\r\n"
    head += "Cache-Control: no-store\r\n\r\n"
    var out = Data(head.utf8)
    out.append(body)
    return out
  }
}

public enum HttpParser {
  /// Largest request head accepted (request line plus headers).
  public static let maxHeadBytes = 16 * 1024
  /// Largest request body accepted (§4.1).
  public static let maxBodyBytes = 1024 * 1024

  /// Headers that must not repeat: a second `Host`, `Authorization` or `Content-Length` makes the
  /// request malformed (which copy would the checks and the body reader use?).
  static let singleHeaders: Set<String> = ["host", "authorization", "content-length"]

  /// Parses a request head (everything before the blank line, without it). Returns `nil` for a
  /// malformed head, including a repeated header from `singleHeaders`.
  public static func parseHead(_ head: Data) -> (method: String, path: String, headers: [String: String])? {
    guard let text = String(data: head, encoding: .utf8) else { return nil }
    var lines = text.components(separatedBy: "\r\n")
    guard !lines.isEmpty else { return nil }
    let requestLine = lines.removeFirst().split(separator: " ", omittingEmptySubsequences: true)
    guard requestLine.count == 3, requestLine[2].hasPrefix("HTTP/1.") else { return nil }
    let method = String(requestLine[0])
    var target = String(requestLine[1])
    if let q = target.firstIndex(of: "?") { target = String(target[..<q]) }
    var headers: [String: String] = [:]
    for line in lines where !line.isEmpty {
      guard let colon = line.firstIndex(of: ":") else { return nil }
      let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      guard !name.isEmpty else { return nil }
      if singleHeaders.contains(name) && headers[name] != nil { return nil }
      headers[name] = value
    }
    return (method, target, headers)
  }

  /// `Content-Length`, or 0 when absent. `nil` when it is not a valid number.
  public static func contentLength(_ headers: [String: String]) -> Int? {
    guard let v = headers["content-length"] else { return 0 }
    guard let n = Int(v), n >= 0 else { return nil }
    return n
  }
}

/// The §11 checks, applied to the headers before the body is read.
public enum Security {
  /// Rule 3: the `Host` hostname must be loopback; any port is accepted.
  public static func hostAllowed(_ host: String?) -> Bool {
    guard var h = host?.lowercased(), !h.isEmpty else { return false }
    if h.hasPrefix("[") {
      guard let end = h.firstIndex(of: "]") else { return false }
      h = String(h[...end])
      return h == "[::1]"
    }
    if let colon = h.firstIndex(of: ":") { h = String(h[..<colon]) }
    return h == "127.0.0.1" || h == "localhost"
  }

  /// Rule 2: `Authorization: Bearer <token>`, compared in constant time for equal lengths.
  public static func tokenMatches(_ authorization: String?, expected: String) -> Bool {
    guard let auth = authorization, auth.hasPrefix("Bearer ") else { return false }
    let given = Array(auth.dropFirst("Bearer ".count).utf8)
    let want = Array(expected.utf8)
    var diff = UInt8(given.count == want.count ? 0 : 1)
    for i in 0..<want.count {
      diff |= want[i] ^ (i < given.count ? given[i] : 0)
    }
    return diff == 0
  }

  /// Returns the response to send instead of serving the request, or `nil` when it may proceed.
  /// Order: `Origin` (403), `Host` (403), token (401).
  public static func check(_ headers: [String: String], token: String) -> HttpResponse? {
    if headers["origin"] != nil { return .empty(403) }
    if !hostAllowed(headers["host"]) { return .empty(403) }
    if !tokenMatches(headers["authorization"], expected: token) { return .empty(401) }
    return nil
  }
}
