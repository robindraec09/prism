// Private XCTest API, isolated here (see PrivateXCTest.h). The techniques are the ones
// WebDriverAgent uses (quiescence switch, event synthesis through the XCTest daemon); this file
// was written for Prism from the public Objective-C runtime and copies no WebDriverAgent code.
// See ../THIRD_PARTY.md.

#import "PrivateXCTest.h"

#import <UIKit/UIKit.h>
#import <objc/message.h>
#import <objc/runtime.h>

// Shapes of the private classes, declared as protocols so nothing links against them.
@protocol PrismPointerEventPath <NSObject>
- (instancetype)initForTouchAtPoint:(CGPoint)point offset:(double)offset;
- (void)liftUpAtOffset:(double)offset;
@end

@protocol PrismSynthesizedEventRecord <NSObject>
- (instancetype)initWithName:(NSString *)name
        interfaceOrientation:(UIInterfaceOrientation)orientation;
- (void)addPointerEventPath:(id)path;
@end

@protocol PrismEventSynthesizing <NSObject>
- (void)synthesizeEvent:(id)event completion:(void (^)(BOOL result, NSError *invokeError))completion;
@end

NSString *const PrismSynthesisTimedOut = @"XCTest did not confirm the event in time";

static NSString *const PrismQuiescencePrefix = @"waitForQuiescenceIncludingAnimationsIdle:";

NSArray<NSString *> *PrismDisableQuiescenceWaits(void) {
  Class cls = NSClassFromString(@"XCUIApplicationProcess");
  if (cls == Nil) {
    return @[];
  }
  unsigned int count = 0;
  Method *methods = class_copyMethodList(cls, &count);
  NSMutableArray<NSString *> *replaced = [NSMutableArray array];
  for (unsigned int i = 0; i < count; i++) {
    Method m = methods[i];
    NSString *name = NSStringFromSelector(method_getName(m));
    if (![name hasPrefix:PrismQuiescencePrefix]) {
      continue;
    }
    // Only void methods whose arguments are all BOOLs are known; leave anything else alone.
    char returnType[16] = {0};
    method_getReturnType(m, returnType, sizeof returnType);
    if (strcmp(returnType, "v") != 0) {
      continue;
    }
    NSUInteger colons = [name componentsSeparatedByString:@":"].count - 1;
    IMP imp = NULL;
    if (colons == 1) {
      imp = imp_implementationWithBlock(^(__unused id me, __unused BOOL animations) {
      });
    } else if (colons == 2) {
      imp = imp_implementationWithBlock(^(__unused id me, __unused BOOL animations,
                                          __unused BOOL preEvent) {
      });
    } else {
      continue;
    }
    method_setImplementation(m, imp);
    [replaced addObject:name];
  }
  free(methods);
  return replaced;
}

static id<PrismEventSynthesizing> _Nullable PrismEventSynthesizer(void) {
  XCUIDevice *device = XCUIDevice.sharedDevice;
  SEL sel = NSSelectorFromString(@"eventSynthesizer");
  if (![device respondsToSelector:sel]) {
    return nil;
  }
  id synthesizer = ((id(*)(id, SEL))objc_msgSend)(device, sel);
  if (![synthesizer respondsToSelector:@selector(synthesizeEvent:completion:)]) {
    return nil;
  }
  return synthesizer;
}

BOOL PrismCanSynthesizeEvents(void) {
  Class pathClass = NSClassFromString(@"XCPointerEventPath");
  Class recordClass = NSClassFromString(@"XCSynthesizedEventRecord");
  return pathClass != Nil && recordClass != Nil &&
         [pathClass instancesRespondToSelector:@selector(initForTouchAtPoint:offset:)] &&
         [pathClass instancesRespondToSelector:@selector(liftUpAtOffset:)] &&
         [recordClass instancesRespondToSelector:@selector(initWithName:interfaceOrientation:)] &&
         [recordClass instancesRespondToSelector:@selector(addPointerEventPath:)] &&
         PrismEventSynthesizer() != nil;
}

NSString *PrismSynthesizeTap(CGPoint point, NSInteger interfaceOrientation,
                             NSTimeInterval holdSeconds, NSTimeInterval timeout,
                             NSMutableDictionary<NSString *, NSNumber *> *timings) {
  if (!PrismCanSynthesizeEvents()) {
    return @"the XCTest event synthesis API is not available";
  }
  Class pathClass = NSClassFromString(@"XCPointerEventPath");
  Class recordClass = NSClassFromString(@"XCSynthesizedEventRecord");
  id<PrismPointerEventPath> path =
      [(id<PrismPointerEventPath>)[pathClass alloc] initForTouchAtPoint:point offset:0];
  [path liftUpAtOffset:holdSeconds];
  UIInterfaceOrientation orientation = interfaceOrientation > 0
                                           ? (UIInterfaceOrientation)interfaceOrientation
                                           : UIInterfaceOrientationPortrait;
  id<PrismSynthesizedEventRecord> record =
      [(id<PrismSynthesizedEventRecord>)[recordClass alloc] initWithName:@"prism.tap"
                                                    interfaceOrientation:orientation];
  [record addPointerEventPath:path];

  __block BOOL done = NO;
  __block NSString *failure = nil;
  NSDate *started = [NSDate date];
  [PrismEventSynthesizer() synthesizeEvent:record
                                completion:^(BOOL result, NSError *invokeError) {
                                  if (!result || invokeError != nil) {
                                    failure = invokeError.localizedDescription
                                                  ?: @"XCTest rejected the event";
                                  }
                                  done = YES;
                                }];
  timings[@"submitMs"] = @(-started.timeIntervalSinceNow * 1000);
  // The completion may arrive on the main queue, which this thread drains: spin, do not block.
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
  while (!done && deadline.timeIntervalSinceNow > 0) {
    [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode
                           beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
  }
  timings[@"confirmMs"] = @(-started.timeIntervalSinceNow * 1000);
  return done ? failure : PrismSynthesisTimedOut;
}

NSInteger PrismInterfaceOrientation(XCUIApplication *app) {
  SEL sel = NSSelectorFromString(@"interfaceOrientation");
  if (![app respondsToSelector:sel]) {
    return 0;
  }
  return ((NSInteger(*)(id, SEL))objc_msgSend)(app, sel);
}

NSDictionary<NSString *, NSArray<NSString *> *> *PrismPrivateSelectors(
    NSArray<NSString *> *classNames, NSArray<NSString *> *needles) {
  NSMutableDictionary<NSString *, NSArray<NSString *> *> *out = [NSMutableDictionary dictionary];
  for (NSString *className in classNames) {
    Class cls = NSClassFromString(className);
    if (cls == Nil) {
      continue;
    }
    NSMutableArray<NSString *> *found = [NSMutableArray array];
    // Instance methods, then class methods (prefixed with "+").
    for (int meta = 0; meta < 2; meta++) {
      Class c = meta ? object_getClass(cls) : cls;
      unsigned int count = 0;
      Method *methods = class_copyMethodList(c, &count);
      for (unsigned int i = 0; i < count; i++) {
        NSString *name = NSStringFromSelector(method_getName(methods[i]));
        for (NSString *needle in needles) {
          if ([name rangeOfString:needle options:NSCaseInsensitiveSearch].location != NSNotFound) {
            [found addObject:meta ? [@"+" stringByAppendingString:name] : name];
            break;
          }
        }
      }
      free(methods);
    }
    out[className] = [found sortedArrayUsingSelector:@selector(compare:)];
  }
  return out;
}
