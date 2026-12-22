// swift-tools-version:5.7
// The runner's platform-independent code (protocol, HTTP server, tree builder), built and unit
// tested on macOS with `swift test`. The Xcode project (project.yml) compiles the same sources
// into the XCTest runner bundle.
import PackageDescription

let package = Package(
  name: "PrismAgentCore",
  platforms: [.macOS(.v12), .iOS(.v16)],
  products: [.library(name: "PrismAgentCore", targets: ["PrismAgentCore"])],
  targets: [
    .target(name: "PrismAgentCore", path: "Sources/PrismAgentCore"),
    .testTarget(
      name: "PrismAgentCoreTests", dependencies: ["PrismAgentCore"],
      path: "Tests/PrismAgentCoreTests"),
  ]
)
