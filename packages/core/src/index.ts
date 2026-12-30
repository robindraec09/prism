/**
 * `@prismtest/core`: Prism's unified API, locators, auto-wait, assertions,
 * runner and driver interface.
 *
 * So far this package holds the platform-neutral driver contract (P0-03) that
 * the web, Android, iOS and cloud drivers implement, the locator engine
 * (`by.*`, platform overrides, matching on the normalised tree; P0-04),
 * auto-wait for actions (`act`) and retrying assertions (`expect`; P0-05), the
 * test runner (`test`, `runTests`, the reporter API; P0-07), and the
 * `formatDuration`, `maskUrl` and secret-masking helpers used in logs, errors and
 * reports. See `docs/design/driver-interface.md`, `docs/design/locator-engine.md`,
 * `docs/design/auto-wait.md` and `docs/design/runner.md`.
 *
 * @packageDocumentation
 */

export { formatDuration } from './format-duration.js';
export { SECRET_URL_PARAM_NAMES, SECRET_URL_PARAM_WORDS, maskUrl } from './mask-url.js';
export {
  COOKIE_PAIR_CAP_WARNING_CODE,
  MIN_SECRET_LENGTH,
  maskSecrets,
  registerCookiePair,
  registerSecret,
  setCookiePairCap,
} from './secrets.js';
export { hideCookieValueInInspect, maskCookieData, maskCookieHeader } from './cookie-mask.js';

export * from './runner/index.js';

export type { OpenString } from './driver/open-string.js';

export { KNOWN_ORIENTATIONS } from './driver/geometry.js';
export type {
  Insets,
  KnownOrientation,
  Orientation,
  Point,
  Rect,
  Rotation,
  ScreenInfo,
} from './driver/geometry.js';

export {
  KNOWN_PLATFORMS,
  KNOWN_ROLES,
  isContextId,
  isKnownRole,
  isWebContext,
  normaliseRole,
} from './driver/tree.js';
export type {
  Ancestor,
  Checked,
  ContextId,
  FindResult,
  Idle,
  KnownPlatform,
  KnownRole,
  MatchedNode,
  NodeFingerprint,
  NodeMatch,
  NodeRef,
  Platform,
  Role,
  Settle,
  UiNode,
  UiNodeBase,
  UiSnapshot,
} from './driver/tree.js';

export {
  KNOWN_NATIVE_ENGINES,
  isPlatformLocator,
  isRegexTextMatch,
  isResolvedLocator,
} from './driver/locator.js';
export type {
  AndLocator,
  CssLocator,
  KnownNativeEngine,
  LabelLocator,
  Locator,
  LocatorFilter,
  LocatorKind,
  LocatorOptions,
  NativeLocator,
  OrLocator,
  PlainTextMatch,
  PlatformLocator,
  PlatformLocatorBranches,
  RegexSpec,
  RegexTextMatch,
  ResolvedLocator,
  RoleLocator,
  TestIdLocator,
  TextLocator,
  TextMatch,
  WithinLocator,
  XPathLocator,
} from './driver/locator.js';

export { by } from './locator/by.js';
export type { PlatformBranches, RoleOptions, TextOptions, TextQuery } from './locator/by.js';
export { compileTextMatch, foldCase, normaliseText } from './locator/text.js';
export type { TextMatcher } from './locator/text.js';
export { platformBranchFor, resolvePlatform } from './locator/platform.js';
export type { PlatformBranch } from './locator/platform.js';
export { describeLocator, findInSnapshot, isHostResolvable } from './locator/match.js';
export type { SnapshotFindOptions } from './locator/match.js';
export { findElements } from './locator/find.js';
export type { FindElementsResult } from './locator/find.js';

export {
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_EXPECT_TIMEOUT_MS,
  getAutoWaitDefaults,
  setAutoWaitDefaults,
} from './wait/config.js';
export type { AutoWaitDefaults } from './wait/config.js';
export { AUTO_WAIT_BACKOFF_MS } from './wait/retry.js';
/**
 * @internal The auto-wait retry loop and its budgets, shared with
 * `@prismtest/api`'s response assertions so both retry the same way. Not a
 * stable API: they may change in any release.
 */
export { HOST_GRACE_MS, budgetUntil, cancelledError, poll } from './wait/retry.js';
/** @internal */
export type { Attempt, PollResult } from './wait/retry.js';
export { act } from './wait/act.js';
export type {
  ActOutcome,
  AutoWaitAction,
  AutoWaitOptions,
  ClearAction,
  LongPressAction,
  SetValueAction,
  TapAction,
  TypeAction,
} from './wait/act.js';
export { expect } from './wait/expect.js';
export type {
  BoundLocator,
  ExpectOptions,
  LocatorAssertions,
  TextExpectOptions,
} from './wait/expect.js';
export { nearestCandidates } from './wait/nearest.js';
export type { NearestCandidate } from './wait/nearest.js';

export { launch } from './launch/launch.js';
export { createApp } from './launch/app.js';
export type {
  App,
  AppSettings,
  LongPressActionOptions,
  SignInOptions,
  SignInSession,
  TypeTextOptions,
} from './launch/app.js';
export { checkLaunchOptions, getLaunchDefaults, setLaunchDefaults } from './launch/options.js';
export type { DriverSpecificOptions, LaunchConfig, LaunchOptions } from './launch/options.js';
export {
  registerDriver,
  registeredDrivers,
  replaceBuiltinDriver,
  resolveDriver,
} from './launch/registry.js';
export type { DriverPackage, DriverSource } from './launch/registry.js';
export { SHARED_LAUNCH_OPTIONS, checkDriverOptions } from './launch/schema.js';
export type {
  CheckDriverOptionsSettings,
  DriverOptionSpec,
  DriverOptionType,
  DriverOptionsSchema,
  DriverOptionsSchemaFor,
} from './launch/schema.js';
export type { BuiltinFixtures } from './launch/fixture.js';

export { isLocatorTarget, isNodeTarget, isPointTarget } from './driver/actions.js';
export type {
  ActedOn,
  ActionMatch,
  ActionOptions,
  ActionResult,
  CallOptions,
  Checks,
  Direction,
  DragOptions,
  ElementActionOptions,
  HideKeyboardResult,
  HitTestResult,
  Key,
  KeyboardState,
  KnownTypeMethod,
  LocatorTarget,
  LongPressOptions,
  NamedKey,
  NodeTarget,
  PinchOptions,
  PointTarget,
  ScrollIntoViewOptions,
  ScrollIntoViewResult,
  ScrollOptions,
  ScrollResult,
  SelectedOption,
  SelectOption,
  SelectResult,
  SwipeOptions,
  Target,
  TypeMethod,
  TypeMode,
  TypeOptions,
  TypeResult,
} from './driver/actions.js';

export { KNOWN_IMAGE_FORMATS } from './driver/screenshot.js';
export type {
  ImageFormat,
  KnownImageFormat,
  Screenshot,
  ScreenshotOptions,
} from './driver/screenshot.js';

export {
  FINAL_NOT_INTERACTABLE_REASONS,
  HOST_ERROR_CODES,
  KNOWN_ERROR_CODES,
  NOT_INTERACTABLE_REASONS,
  PrismAssertionError,
  PrismError,
  STATELESS_COMMANDS,
  defaultRetryable,
  isKnownErrorCode,
  isPrismError,
} from './driver/errors.js';
export type {
  ErrorCode,
  HostErrorCode,
  KnownErrorCode,
  KnownNotInteractableReason,
  NotInteractableReason,
  PrismAssertionErrorOptions,
  PrismErrorOptions,
  RetryContext,
  WireError,
} from './driver/errors.js';

export {
  checkSessionCookie,
  compileCookieFilter,
  isHostOnlyCookie,
  registerCookieSecrets,
} from './driver/cookies.js';
export type {
  CookieCaller,
  CookieFilter,
  CookieMatcher,
  CookieSameSite,
  SessionCookie,
} from './driver/cookies.js';

export { KNOWN_CAPABILITIES } from './driver/capabilities.js';
export type { Capability, KnownCapability } from './driver/capabilities.js';

export type {
  AppSpec,
  DeviceInfo,
  Driver,
  DriverLaunchOptions,
  DriverSession,
  FindOptions,
  SessionInfo,
  TreeOptions,
  WaitForIdleOptions,
} from './driver/driver.js';

export {
  OPTIONAL_SESSION_MEMBERS,
  requireSessionMember,
  unsupportedMember,
} from './driver/members.js';
export type { OptionalSessionMember } from './driver/members.js';

export { KNOWN_APP_STATES } from './driver/lifecycle.js';
export type {
  AppLaunch,
  AppState,
  InstalledApp,
  KnownAppState,
  LaunchAppResult,
  ResetAppOptions,
} from './driver/lifecycle.js';

export { KNOWN_VIDEO_FORMATS } from './driver/recording.js';
export type { KnownVideoFormat, Recording, RecordingOptions } from './driver/recording.js';

export type {
  ContextInfo,
  ContextList,
  NativeContextInfo,
  UninspectableWebView,
  WebContextInfo,
  WebViewDescriptor,
} from './driver/contexts.js';

export { KNOWN_CRASH_KINDS, KNOWN_DRIVER_EVENTS } from './driver/events.js';
export type {
  DriverEvent,
  DriverEventListener,
  DriverEventMap,
  DriverEventName,
  KnownCrashKind,
} from './driver/events.js';

export {
  KNOWN_EVENT_SOURCES,
  PROTOCOL_RANGE,
  PROTOCOL_VERSION,
  negotiateProtocol,
  toWireVersion,
} from './driver/wire.js';
export type {
  AgentInfo,
  GapFrame,
  HealthBody,
  HelloParams,
  HelloResult,
  KnownEventSource,
  ProtocolRange,
  ProtocolVersion,
  ResumeFrame,
  Timing,
  VersionBody,
  WireContextListResult,
  WireEvent,
  WireFailure,
  WireRequest,
  WireResponse,
  WireScreenshot,
  WireSuccess,
} from './driver/wire.js';
