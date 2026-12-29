// The only place that touches private XCTest API (docs/design/protocol.md §9.1, risk R1, §14 Q1).
// Before using a private method, every function checks that its class exists and that the
// method's type encoding (return type and every argument type) is the shape this file calls. A
// new Xcode that drops a selector or changes one of those types makes the runner fall back to
// public API instead of passing wrong arguments. Not covered: the parameters of a block argument
// (the runtime encodes any block as `@?`), here the completion of `synthesizeEvent:completion:`,
// and changes in meaning that keep the types (docs/design/ios-runner.md §11).

#import <Foundation/Foundation.h>
#import <XCTest/XCTest.h>

NS_ASSUME_NONNULL_BEGIN

/// What `PrismSynthesizeTap` returns when XCTest does not confirm the event in time.
extern NSString *const PrismSynthesisTimedOut;

/// Replaces `-[XCUIApplicationProcess waitForQuiescenceIncludingAnimationsIdle:]` (and its newer
/// `…isPreEvent:` variant) with no-ops, so snapshots and events do not wait for the app to be
/// idle. Returns the selectors replaced; empty when the private API is missing.
NSArray<NSString *> *PrismDisableQuiescenceWaits(void);

/// Whether taps can be synthesised directly through the XCTest daemon (`XCPointerEventPath`,
/// `XCSynthesizedEventRecord`, `-[XCUIDevice eventSynthesizer]`).
BOOL PrismCanSynthesizeEvents(void);

/// Taps a point in screen points: touch down, hold `holdSeconds`, lift. Blocks (spinning the
/// current run loop) until XCTest confirms the event or `timeout` passes. Returns nil on
/// success, else a description of the failure.
/// `timings`, when given, receives `submitMs` (until the synthesis call returned) and
/// `confirmMs` (until XCTest confirmed the event).
NSString *_Nullable PrismSynthesizeTap(CGPoint point, NSInteger interfaceOrientation,
                                       NSTimeInterval holdSeconds, NSTimeInterval timeout,
                                       NSMutableDictionary<NSString *, NSNumber *> *_Nullable timings);

/// The type encodings checked so far, by `-[Class selector]`, as `<return> <arg> …` with type
/// qualifiers removed, plus `ok` or `mismatch`. Spike diagnostics for `hello`.
NSDictionary<NSString *, NSString *> *PrismCheckedSignatures(void);

/// `-[XCUIApplication interfaceOrientation]` (private), or 0 when unavailable.
NSInteger PrismInterfaceOrientation(XCUIApplication *app);

/// Spike diagnostics: selector names of the given private classes that contain one of
/// `needles` (case-insensitive), by class. Reads the runtime only; calls nothing.
NSDictionary<NSString *, NSArray<NSString *> *> *PrismPrivateSelectors(
    NSArray<NSString *> *classNames, NSArray<NSString *> *needles);

NS_ASSUME_NONNULL_END
