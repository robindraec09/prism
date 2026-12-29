// HTTP/1.1 server on POSIX sockets, bound to 127.0.0.1 only (docs/design/protocol.md §4.4, §11).
// One thread accepts; each connection gets its own thread. No third-party code.

import Foundation

#if canImport(Darwin)
  import Darwin
#endif

public enum HttpServerError: Error, CustomStringConvertible {
  case socket(String, Int32)

  public var description: String {
    switch self {
    case .socket(let what, let errno): return "\(what) failed: \(String(cString: strerror(errno)))"
    }
  }
}

public final class HttpServer {
  public typealias Handler = (HttpRequest) -> HttpResponse

  private let requestedPort: UInt16
  private let token: String
  private let handler: Handler
  private var listenFd: Int32 = -1
  private let lock = NSLock()
  private var stopped = false
  private var openConnections = Set<Int32>()
  /// Most simultaneous connections; further ones are closed at once.
  public let maxConnections = 16
  /// Port actually bound (differs from the requested one when that was 0).
  public private(set) var port: UInt16 = 0

  public init(port: UInt16, token: String, handler: @escaping Handler) {
    self.requestedPort = port
    self.token = token
    self.handler = handler
  }

  public func start() throws {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw HttpServerError.socket("socket", errno) }
    var one: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = requestedPort.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bound = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bound == 0 else {
      let e = errno
      close(fd)
      throw HttpServerError.socket("bind 127.0.0.1:\(requestedPort)", e)
    }
    guard listen(fd, 16) == 0 else {
      let e = errno
      close(fd)
      throw HttpServerError.socket("listen", e)
    }
    var actual = sockaddr_in()
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &actual) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) }
    }
    port = UInt16(bigEndian: actual.sin_port)
    listenFd = fd
    let t = Thread { [weak self] in self?.acceptLoop(fd) }
    t.name = "prism-http-accept"
    t.start()
  }

  public func stop() {
    lock.lock()
    stopped = true
    let fds = openConnections
    let lfd = listenFd
    listenFd = -1
    lock.unlock()
    if lfd >= 0 {
      shutdown(lfd, SHUT_RDWR)
      close(lfd)
    }
    for c in fds { shutdown(c, SHUT_RDWR) }
  }

  private var isStopped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return stopped
  }

  private func acceptLoop(_ fd: Int32) {
    var backoffMs: UInt32 = 10
    while !isStopped {
      let c = accept(fd, nil, nil)
      if c < 0 {
        if isStopped { return }
        usleep(backoffMs * 1000)
        backoffMs = Swift.min(backoffMs * 2, 1000)
        continue
      }
      backoffMs = 10
      var one: Int32 = 1
      // A write to a closed connection must not raise SIGPIPE: it would kill the test runner.
      setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
      setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
      lock.lock()
      let full = openConnections.count >= maxConnections
      if !full { openConnections.insert(c) }
      lock.unlock()
      if full {
        close(c)
        continue
      }
      let t = Thread { [weak self] in
        self?.serve(c)
        self?.closeConnection(c)
      }
      t.name = "prism-http-conn"
      t.start()
    }
  }

  private func closeConnection(_ c: Int32) {
    lock.lock()
    openConnections.remove(c)
    lock.unlock()
    close(c)
  }

  private static func setReadTimeout(_ c: Int32, seconds: Int) {
    var tv = timeval(tv_sec: seconds, tv_usec: 0)
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
  }

  /// Serves requests on one connection until it closes, times out or breaks the protocol.
  private func serve(_ c: Int32) {
    var buffer = Data()
    var authorised = false
    var chunk = [UInt8](repeating: 0, count: 64 * 1024)
    let separator = Data("\r\n\r\n".utf8)
    while !isStopped {
      // Unauthorised connections get 5 s for their whole header, authorised ones 120 s
      // (keep-alive). A deadline, not only a per-read timeout: a client that sends one byte
      // every few seconds cannot hold a connection slot open.
      let headerDeadline = Date().addingTimeInterval(authorised ? 120 : 5)
      var headEnd = buffer.range(of: separator)
      while headEnd == nil {
        let remaining = headerDeadline.timeIntervalSinceNow
        if remaining <= 0 { return }
        HttpServer.setReadTimeout(c, seconds: Swift.max(1, Int(remaining.rounded(.up))))
        if buffer.count > HttpParser.maxHeadBytes {
          sendAll(c, HttpResponse.empty(431).serialised(keepAlive: false))
          return
        }
        let n = recv(c, &chunk, chunk.count, 0)
        if n <= 0 { return }
        buffer.append(contentsOf: chunk[0..<n])
        headEnd = buffer.range(of: separator)
      }
      guard let end = headEnd else { return }
      let head = buffer.subdata(in: buffer.startIndex..<end.lowerBound)
      buffer.removeSubrange(buffer.startIndex..<end.upperBound)
      guard let parsed = HttpParser.parseHead(head) else {
        sendAll(c, HttpResponse.empty(400).serialised(keepAlive: false))
        return
      }
      if let denied = Security.check(parsed.headers, token: token) {
        sendAll(c, denied.serialised(keepAlive: false))
        return
      }
      authorised = true
      // Only Content-Length bodies are supported; refusing chunked bodies avoids ambiguity.
      guard parsed.headers["transfer-encoding"] == nil,
        let length = HttpParser.contentLength(parsed.headers)
      else {
        sendAll(c, HttpResponse.empty(400).serialised(keepAlive: false))
        return
      }
      if length > HttpParser.maxBodyBytes {
        sendAll(c, HttpResponse.empty(413).serialised(keepAlive: false))
        return
      }
      while buffer.count < length {
        let n = recv(c, &chunk, Swift.min(chunk.count, length - buffer.count), 0)
        if n <= 0 { return }
        buffer.append(contentsOf: chunk[0..<n])
      }
      let body = buffer.subdata(in: buffer.startIndex..<(buffer.startIndex + length))
      buffer.removeSubrange(buffer.startIndex..<(buffer.startIndex + length))
      let request = HttpRequest(
        method: parsed.method, path: parsed.path, headers: parsed.headers, body: body)
      let response = handler(request)
      let keepAlive = !request.wantsClose
      if !sendAll(c, response.serialised(keepAlive: keepAlive)) || !keepAlive { return }
    }
  }

  @discardableResult
  private func sendAll(_ c: Int32, _ data: Data) -> Bool {
    data.withUnsafeBytes { (buf: UnsafeRawBufferPointer) -> Bool in
      guard let base = buf.baseAddress else { return true }
      var sent = 0
      while sent < buf.count {
        let n = send(c, base + sent, buf.count - sent, 0)
        if n <= 0 { return false }
        sent += n
      }
      return true
    }
  }
}
