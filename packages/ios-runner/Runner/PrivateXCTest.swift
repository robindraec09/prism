// The only file that touches private XCTest API (docs/design/protocol.md §9.1, risk R1, §14 Q1).
//
// XCTest waits for the app to be quiescent (idle main run loop and no running animations) before
// it takes a snapshot and before and after it synthesises an event. An endless animation stalls
// every command, and even a quiet app pays for the check. WebDriverAgent switches this off by
// replacing `-[XCUIApplicationProcess waitForQuiescenceIncludingAnimationsIdle:]`; this file uses
// the same technique, written from scratch with the Objective-C runtime. Newer Xcode versions add
// an `isPreEvent:` argument, so every selector with the known prefix is replaced.

import Foundation
import ObjectiveC

enum PrivateXCTest {
  static let processClassName = "XCUIApplicationProcess"
  static let selectorPrefix = "waitForQuiescenceIncludingAnimationsIdle:"

  /// Replaces the quiescence waits with no-ops. Returns the selectors replaced; empty when the
  /// private API is missing (the runner then keeps public behaviour and does not advertise
  /// `idle.noImplicit`).
  static func disableQuiescenceWaits() -> [String] {
    guard let cls = NSClassFromString(processClassName) else { return [] }
    var count: UInt32 = 0
    guard let methods = class_copyMethodList(cls, &count) else { return [] }
    defer { free(methods) }
    var replaced: [String] = []
    for i in 0..<Int(count) {
      let method = methods[i]
      let name = NSStringFromSelector(method_getName(method))
      guard name.hasPrefix(selectorPrefix) else { continue }
      // Only void methods with BOOL arguments are known; leave anything else alone.
      let rawReturnType = method_copyReturnType(method)
      let returnType = String(cString: rawReturnType)
      free(rawReturnType)
      guard returnType == "v" else { continue }
      let colons = name.filter { $0 == ":" }.count
      let imp: IMP
      switch colons {
      case 1:
        let block: @convention(block) (AnyObject, Bool) -> Void = { _, _ in }
        imp = imp_implementationWithBlock(block)
      case 2:
        let block: @convention(block) (AnyObject, Bool, Bool) -> Void = { _, _, _ in }
        imp = imp_implementationWithBlock(block)
      default:
        continue
      }
      method_setImplementation(method, imp)
      replaced.append(name)
    }
    return replaced
  }
}
