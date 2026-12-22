# Prism iOS runner (`packages/ios-runner`)

The on-device side of the Prism iOS driver: an XCTest UI-testing bundle that serves the
host<->agent protocol (`docs/design/protocol.md`) over HTTP on `127.0.0.1`. Status: **P0-10
spike** (`hello`, `device.info`, `session.start`/`stop`, `tree.get`, point `action.tap`). Design,
measurements and findings: [`docs/design/ios-runner.md`](../../docs/design/ios-runner.md).

Not an npm package: the host package [`@prismtest/ios`](../ios) builds and starts it.

## Layout

| Path | What |
| --- | --- |
| `Sources/PrismAgentCore/` | Platform-independent Swift (Foundation only): protocol envelope, version negotiation, sessions, the single executor with `busy`/`timeout`, HTTP/1.1 server on POSIX sockets with the §11 checks, the normalised tree builder and role mapping |
| `Tests/PrismAgentCoreTests/` | `swift test` unit tests for the above, including the server over a real socket |
| `Runner/` | The XCTest side: `PrismRunnerTests.testRunAgent` (entry point), `XCTestBackend.swift` (snapshots, taps, app launch), `PrivateXCTest.{h,m}` (the only private XCTest API, R1) |
| `Fixture/` | `PrismFixture`, a small UIKit app with known screens and a touch recorder, used for the measurements and the z-order checks |
| `project.yml` | XcodeGen spec for `PrismRunner.xcodeproj` (generated, not committed) |
| `Package.swift` | SwiftPM package for `PrismAgentCore` and its tests |
| `THIRD_PARTY.md` | What was taken from WebDriverAgent (design only, no code) |

## Build and run by hand

macOS with Xcode 15 or later and an iOS 16+ simulator runtime, plus
[XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`). Simulator builds are
ad-hoc signed: no Apple account, certificate or provisioning profile.

```sh
cd packages/ios-runner
swift test                                   # PrismAgentCore unit tests (no simulator)
xcodegen generate                            # writes PrismRunner.xcodeproj
xcodebuild build-for-testing -project PrismRunner.xcodeproj -scheme PrismRunner \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build/DerivedData
UDID=$(xcrun simctl list devices available | grep -m1 -E 'iPhone [0-9]+ \(' | grep -oE '[0-9A-F-]{36}')
xcrun simctl boot "$UDID"; xcrun simctl bootstatus "$UDID" -b
TOKEN=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')
TEST_RUNNER_PRISM_PORT=8100 TEST_RUNNER_PRISM_TOKEN="$TOKEN" \
  xcodebuild test-without-building -project PrismRunner.xcodeproj -scheme PrismRunner \
  -destination "id=$UDID" -derivedDataPath build/DerivedData \
  -only-testing:PrismRunner/PrismRunnerTests/testRunAgent -test-timeouts-enabled NO &
until curl -sf -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8100/version; do sleep 1; done
```

The runner reads (through xcodebuild's `TEST_RUNNER_` forwarding, protocol §4.4):

| Variable | Default | Meaning |
| --- | --- | --- |
| `TEST_RUNNER_PRISM_TOKEN` | required | Bearer token, at least 32 characters (§11). Never printed |
| `TEST_RUNNER_PRISM_PORT` | `7100` | Loopback port; `0` picks a free one (printed in the ready line) |
| `TEST_RUNNER_PRISM_IDLE_TIMEOUT_MS` | 30 min | Stops after this long without a request (§11 rule 6) |
| `TEST_RUNNER_PRISM_PRIVATE_API` | `on` | `on`: XCTest's quiescence waits off and taps synthesised through the XCTest daemon (§9.1, R1). `off`: public API only |

It prints `PRISM_AGENT_READY port=<n> instance=<id> protocol=1.0.0` when it serves, or
`PRISM_AGENT_FAILED <reason>` when it cannot start. Stop it by ending `xcodebuild` and running
`xcrun simctl terminate "$UDID" io.prismtest.runner.xctrunner`.

The easier path is the host harness: `node packages/ios/dist/spike.js --build` (see
[`packages/ios/README.md`](../ios/README.md)).
