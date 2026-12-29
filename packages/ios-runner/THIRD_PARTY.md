# Third-party code and references

## Code copied into this package

None. Every file in `packages/ios-runner` was written for Prism and is under the repository's MIT
licence.

## References (no code copied)

| Project | Licence | What was taken from it |
| --- | --- | --- |
| [WebDriverAgent](https://github.com/appium/WebDriverAgent) (originally Facebook, now maintained by the Appium project) | BSD-3-Clause | Design ideas only, as the PRD decision for IOS-1 asks: (1) the runner is a UI test (`bundle.ui-testing`) whose single test method starts an HTTP server and keeps the main run loop spinning, so XCTest work runs on the main thread; (2) the runner targets any installed app with `XCUIApplication(bundleIdentifier:)`; (3) XCTest's quiescence waits are switched off by replacing `-[XCUIApplicationProcess waitForQuiescenceIncludingAnimationsIdle:]` (and its newer `isPreEvent:` variant) with a no-op through the Objective-C runtime; (4) taps are synthesised through the XCTest daemon with `XCPointerEventPath`, `XCSynthesizedEventRecord` and `-[XCUIDevice eventSynthesizer]` instead of `XCUICoordinate.tap()`. Items 3 and 4 are in `Runner/PrivateXCTest.m`, written from scratch against Prism's own declarations of those private shapes. The HTTP server, JSON handling, tree builder and protocol code are Prism's own and follow `docs/design/protocol.md`, not WebDriverAgent's WebDriver API |

If a later change copies code from WebDriverAgent, the copied file must keep WebDriverAgent's BSD
licence notice at the top, and this file must list the file and what was copied.

## Build tools (not shipped)

| Tool | Licence | Use |
| --- | --- | --- |
| [XcodeGen](https://github.com/yonaskolb/XcodeGen) | MIT | Generates `PrismRunner.xcodeproj` from `project.yml` |
| Xcode, XCTest, the iOS SDK and simulators | Apple's Xcode licence | Build and run the runner. Shipped binaries link only Apple system frameworks |

No third-party runtime dependency: the runner links Foundation, UIKit, XCTest and the
Objective-C runtime only. There is no dependency on Appium or the Appium XCUITest driver.
