// The only place that touches private XCTest API (docs/design/protocol.md §9.1, risk R1, §14 Q1).
// Every function checks that the private classes and selectors exist first, so a new Xcode that
// drops them makes the runner fall back to public API instead of crashing.

#import <Foundation/Foundation.h>
#import <XCTest/XCTest.h>

NS_ASSUME_NONNULL_BEGIN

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
NSString *_Nullable PrismSynthesizeTap(CGPoint point, NSInteger interfaceOrientation,
                                       NSTimeInterval holdSeconds, NSTimeInterval timeout);

/// `-[XCUIApplication interfaceOrientation]` (private), or 0 when unavailable.
NSInteger PrismInterfaceOrientation(XCUIApplication *app);

NS_ASSUME_NONNULL_END
