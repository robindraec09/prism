// Protocol basics shared by the dispatcher and the tree builder (docs/design/protocol.md §5, §6).
// Plain Foundation: this file compiles into the XCTest runner bundle and into the SwiftPM package
// that `swift test` runs on macOS.

import Foundation

/// A JSON object as produced by `JSONSerialization`. `NSNull` stands for JSON `null`.
public typealias JSONObject = [String: Any]

/// The protocol range this agent speaks (§5.1). Only `MAJOR.MINOR` takes part in negotiation.
public enum AgentProtocol {
  public static let min = ProtoVersion(major: 1, minor: 0)
  public static let max = ProtoVersion(major: 1, minor: 0)
  /// Full version printed in the ready line.
  public static let full = "1.0.0"
  public static let agentName = "prism-ios-runner"
  public static let agentVersion = "0.0.0"
}

/// A `MAJOR.MINOR` protocol version (§5.1).
public struct ProtoVersion: Comparable, CustomStringConvertible, Equatable {
  public let major: Int
  public let minor: Int

  public init(major: Int, minor: Int) {
    self.major = major
    self.minor = minor
  }

  /// Parses `"1.0"`. Anything else (including `"1.0.0"` or `"1"`) gives `nil`.
  public init?(_ text: String) {
    let parts = text.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 2,
      let major = Int(parts[0]), let minor = Int(parts[1]),
      major >= 0, minor >= 0,
      String(major) == parts[0], String(minor) == parts[1]
    else { return nil }
    self.major = major
    self.minor = minor
  }

  public var description: String { "\(major).\(minor)" }

  public static func < (a: ProtoVersion, b: ProtoVersion) -> Bool {
    a.major != b.major ? a.major < b.major : a.minor < b.minor
  }
}

/// Picks the highest version both sides support, or `nil` when the ranges do not overlap (§5.1).
public func negotiate(
  hostMin: ProtoVersion, hostMax: ProtoVersion,
  agentMin: ProtoVersion = AgentProtocol.min, agentMax: ProtoVersion = AgentProtocol.max
) -> ProtoVersion? {
  let high = Swift.min(hostMax, agentMax)
  let low = Swift.max(hostMin, agentMin)
  return low <= high ? high : nil
}

/// A protocol-level error (§6.2, §6.3). Sent with HTTP 200 and `ok: false`.
public struct ProtocolError: Error, CustomStringConvertible {
  public let code: String
  public let message: String
  public let retryable: Bool
  public let details: JSONObject?

  public init(code: String, message: String, retryable: Bool = false, details: JSONObject? = nil) {
    self.code = code
    self.message = message
    self.retryable = retryable
    self.details = details
  }

  public var description: String { "\(code): \(message)" }

  public var json: JSONObject {
    var e: JSONObject = ["code": code, "message": message, "retryable": retryable]
    if let details = details { e["details"] = details }
    return e
  }

  public static func invalidRequest(_ message: String, param: String? = nil) -> ProtocolError {
    ProtocolError(
      code: "invalid-request", message: message, retryable: false,
      details: param.map { ["param": $0] })
  }

  public static func unsupported(_ feature: String, _ message: String) -> ProtocolError {
    ProtocolError(
      code: "unsupported", message: message, retryable: false, details: ["feature": feature])
  }

  public static func internalError(_ error: Error) -> ProtocolError {
    ProtocolError(
      code: "internal",
      message:
        "The iOS runner failed unexpectedly (\(type(of: error))). Report a bug with the runner log.",
      retryable: false,
      details: ["exception": String(describing: type(of: error)), "reason": "\(error)"])
  }
}

/// Agent instance IDs: 8 random lower-case base32 characters (§5.3).
public enum InstanceId {
  private static let alphabet = Array("abcdefghijklmnopqrstuvwxyz234567")

  public static func generate() -> String {
    var g = SystemRandomNumberGenerator()
    return String((0..<8).map { _ in alphabet[Int(g.next() % UInt64(alphabet.count))] })
  }

  public static func isValid(_ s: String) -> Bool {
    s.count == 8 && s.allSatisfy { alphabet.contains($0) }
  }
}

/// ISO 8601 UTC timestamps with milliseconds (§2.1 `capturedAt`, §6.2 `timing.startedAt`).
public enum Clock {
  private static let formatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    f.timeZone = TimeZone(identifier: "UTC")
    return f
  }()
  private static let lock = NSLock()

  public static func iso(_ date: Date) -> String {
    lock.lock()
    defer { lock.unlock() }
    return formatter.string(from: date)
  }

  /// Milliseconds since `start`, rounded to 0.1 ms.
  public static func ms(since start: Date) -> Double {
    (Date().timeIntervalSince(start) * 10_000).rounded() / 10
  }
}

/// `NSNull` for `nil`, the value otherwise.
@inline(__always)
public func orNull(_ value: Any?) -> Any { value ?? NSNull() }

/// True when a decoded JSON value is a JSON boolean (not the number 0 or 1).
public func isJSONBool(_ value: Any?) -> Bool {
  guard let n = value as? NSNumber else { return false }
  return CFGetTypeID(n) == CFBooleanGetTypeID()
}

/// Typed access to a command's `params` that answers `invalid-request` naming the parameter (§5.2).
public struct Params {
  public let raw: JSONObject
  /// Prefix for nested parameter names in messages, for example `filter.`.
  public let prefix: String

  public init(_ raw: JSONObject, prefix: String = "") {
    self.raw = raw
    self.prefix = prefix
  }

  public func has(_ name: String) -> Bool {
    guard let v = raw[name] else { return false }
    return !(v is NSNull)
  }

  public func bool(_ name: String) throws -> Bool? {
    guard has(name) else { return nil }
    guard isJSONBool(raw[name]) else {
      throw ProtocolError.invalidRequest("\(prefix)\(name) must be a boolean.", param: prefix + name)
    }
    return (raw[name] as? NSNumber)?.boolValue
  }

  public func number(_ name: String) throws -> Double? {
    guard has(name) else { return nil }
    guard let n = raw[name] as? NSNumber, !isJSONBool(n), n.doubleValue.isFinite else {
      throw ProtocolError.invalidRequest("\(prefix)\(name) must be a number.", param: prefix + name)
    }
    return n.doubleValue
  }

  public func int(_ name: String, min: Int = Int.min, max: Int = Int.max) throws -> Int? {
    guard let d = try number(name) else { return nil }
    guard d.rounded() == d, d >= Double(min), d <= Double(max) else {
      throw ProtocolError.invalidRequest(
        "\(prefix)\(name) must be an integer from \(min) to \(max).", param: prefix + name)
    }
    return Int(d)
  }

  public func string(_ name: String) throws -> String? {
    guard has(name) else { return nil }
    guard let s = raw[name] as? String else {
      throw ProtocolError.invalidRequest("\(prefix)\(name) must be a string.", param: prefix + name)
    }
    return s
  }

  public func object(_ name: String) throws -> Params? {
    guard has(name) else { return nil }
    guard let o = raw[name] as? JSONObject else {
      throw ProtocolError.invalidRequest(
        "\(prefix)\(name) must be an object.", param: prefix + name)
    }
    return Params(o, prefix: "\(prefix)\(name).")
  }

  public func stringArray(_ name: String) throws -> [String]? {
    guard has(name) else { return nil }
    guard let a = raw[name] as? [Any], let s = a as? [String], s.count == a.count else {
      throw ProtocolError.invalidRequest(
        "\(prefix)\(name) must be an array of strings.", param: prefix + name)
    }
    return s
  }

  public func stringMap(_ name: String) throws -> [String: String]? {
    guard has(name) else { return nil }
    guard let o = raw[name] as? JSONObject else {
      throw ProtocolError.invalidRequest(
        "\(prefix)\(name) must be an object of strings.", param: prefix + name)
    }
    var out: [String: String] = [:]
    for (k, v) in o {
      guard let s = v as? String else {
        throw ProtocolError.invalidRequest(
          "\(prefix)\(name).\(k) must be a string.", param: "\(prefix)\(name).\(k)")
      }
      out[k] = s
    }
    return out
  }

  /// A string that must be one of `allowed`.
  public func oneOf(_ name: String, _ allowed: [String]) throws -> String? {
    guard let s = try string(name) else { return nil }
    guard allowed.contains(s) else {
      throw ProtocolError(
        code: "invalid-request",
        message: "\(prefix)\(name) must be one of \(allowed.joined(separator: ", ")); got \"\(s)\".",
        retryable: false,
        details: ["param": prefix + name, "allowed": allowed])
    }
    return s
  }
}

public enum Json {
  /// Decodes a request body that must be a JSON object.
  public static func parseObject(_ data: Data) throws -> JSONObject {
    let value: Any
    do {
      value = try JSONSerialization.jsonObject(with: data, options: [])
    } catch {
      throw ProtocolError.invalidRequest("The request body is not valid JSON.")
    }
    guard let obj = value as? JSONObject else {
      throw ProtocolError.invalidRequest("The request body must be a JSON object.")
    }
    return obj
  }

  /// Encodes a JSON object. Never throws: values that JSON cannot hold are a bug, reported as
  /// an `internal` error body instead.
  public static func encode(_ obj: JSONObject) -> Data {
    if JSONSerialization.isValidJSONObject(obj),
      let data = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes])
    {
      return data
    }
    return Data(
      #"{"ok":false,"error":{"code":"internal","message":"The runner produced a response that is not valid JSON.","retryable":false}}"#
        .utf8)
  }
}
