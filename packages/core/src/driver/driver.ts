import type {
  ActionOptions,
  ActionResult,
  CallOptions,
  ElementActionOptions,
  DragOptions,
  HideKeyboardResult,
  HitTestResult,
  Key,
  KeyboardState,
  LongPressOptions,
  PinchOptions,
  ScrollIntoViewOptions,
  ScrollIntoViewResult,
  ScrollOptions,
  ScrollResult,
  SelectOption,
  SelectResult,
  SwipeOptions,
  Target,
  TypeOptions,
  TypeResult,
} from './actions.js';
import type { Capability } from './capabilities.js';
import type { DriverOptionsSchema } from '../launch/schema.js';
import type { ContextList } from './contexts.js';
import type { CookieFilter, SessionCookie } from './cookies.js';
import type { DriverEventListener } from './events.js';
import type { Point, ScreenInfo } from './geometry.js';
import type {
  AppLaunch,
  AppState,
  InstalledApp,
  LaunchAppResult,
  ResetAppOptions,
} from './lifecycle.js';
import type { ResolvedLocator } from './locator.js';
import type { Recording, RecordingOptions } from './recording.js';
import type { Screenshot, ScreenshotOptions } from './screenshot.js';
import type { ContextId, FindResult, Idle, NodeRef, Platform, Settle, UiSnapshot } from './tree.js';
import type { AgentInfo, ProtocolVersion } from './wire.js';

/**
 * The device a session runs on (wire result of `device.info`).
 *
 * Web drivers fill it from the browser and the host: `platform` is `web`;
 * `osVersion` is the host OS name and version (for example `macOS 15.1`,
 * from the browser's reported platform or Node's `os` module); `model` is the
 * browser's device descriptor when emulating one (for example `Pixel 7`),
 * else `desktop`; `emulator` is `false` (device emulation in a desktop
 * browser is not an emulator); `screen` is the viewport in CSS pixels with
 * `scale` = `devicePixelRatio`; `browser` names the browser and its version.
 *
 * @example
 * ```ts
 * import type { DeviceInfo } from '@prismtest/core';
 *
 * const emulator: DeviceInfo = {
 *   platform: 'android', osVersion: '14', apiLevel: 34, model: 'sdk_gphone64_x86_64',
 *   emulator: true, serial: 'emulator-5554',
 *   screen: { width: 360, height: 800, scale: 3, rotation: 0, orientation: 'portrait' },
 * };
 *
 * const chrome: DeviceInfo = {
 *   platform: 'web', osVersion: 'Linux 6.8', model: 'desktop', emulator: false,
 *   browser: { name: 'chromium', version: '131.0.6778.85' },
 *   screen: { width: 1280, height: 720, scale: 1, rotation: 0, orientation: 'landscape' },
 * };
 * ```
 */
export interface DeviceInfo {
  readonly platform: Platform;
  readonly osVersion: string;
  /** Android API level. */
  readonly apiLevel?: number;
  readonly model: string;
  /** adb serial; filled by the host driver, never by the agent. */
  readonly serial?: string;
  /** iOS UDID; filled by the host driver. */
  readonly udid?: string;
  /** `true` for emulators and simulators; always `false` for browsers. */
  readonly emulator: boolean;
  readonly screen: ScreenInfo;
  /** BCP 47 locale, for example `en-GB`. */
  readonly locale?: string;
  /** IANA time zone, for example `Europe/London`. */
  readonly timeZone?: string;
  /** Web sessions only: the browser under test. */
  readonly browser?: { readonly name: string; readonly version: string };
}

/**
 * What a started session is attached to.
 *
 * @example
 * ```ts
 * import type { SessionInfo } from '@prismtest/core';
 *
 * const label = (s: SessionInfo) => `${s.platform} ${s.device.model} (${s.id})`;
 * ```
 */
export interface SessionInfo {
  /** Session ID; for agent drivers `<instanceId>.sess-<n>`. */
  readonly id: string;
  readonly platform: Platform;
  readonly device: DeviceInfo;
  /** Negotiated protocol version; agent-based drivers only. */
  readonly protocol?: ProtocolVersion;
  /** The on-device agent; agent-based drivers only. */
  readonly agent?: AgentInfo;
}

/**
 * The app a native session starts (protocol `session.start` `app`).
 *
 * @example
 * ```ts
 * import type { AppSpec } from '@prismtest/core';
 *
 * const shop: AppSpec = { id: 'com.example.shop', activity: '.MainActivity', args: ['--demo'] };
 * ```
 */
export interface AppSpec {
  /** Android package name or iOS bundle ID. */
  readonly id: string;
  /** Android only: activity to start. */
  readonly activity?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Platform-neutral options for {@link Driver.launch}. Each driver adds its own
 * options through the `TOptions` type parameter of {@link Driver}.
 *
 * @example
 * ```ts
 * import type { DriverLaunchOptions } from '@prismtest/core';
 *
 * const android: DriverLaunchOptions = { device: 'emulator-5554', app: { id: 'com.example.shop' } };
 * const chrome: DriverLaunchOptions = { headless: true, timeoutMs: 2_000 };
 * ```
 */
export interface DriverLaunchOptions extends CallOptions {
  /** App to start (native and hybrid). */
  readonly app?: AppSpec;
  /** Device to use: adb serial, simulator UDID, or a driver-specific name. Default: driver's choice. */
  readonly device?: string;
  /** Run without a visible window, where the platform allows it. */
  readonly headless?: boolean;
}

/**
 * Options for capturing the UI tree (protocol `tree.get`).
 *
 * @example
 * ```ts
 * import type { TreeOptions } from '@prismtest/core';
 *
 * const forFailureDump: TreeOptions = { webContent: 'include', include: { raw: true } };
 * const quick: TreeOptions = { filter: { visibleOnly: true }, settle: { maxWaitMs: 200, quietMs: 50 } };
 * ```
 */
export interface TreeOptions extends CallOptions {
  readonly maxDepth?: number;
  /** Default 5000. */
  readonly maxNodes?: number;
  /** Capture only this subtree. */
  readonly root?: NodeRef;
  readonly filter?: { readonly visibleOnly?: boolean };
  /** Include the `raw` platform attributes. */
  readonly include?: { readonly raw?: boolean };
  /** Native `webContent` nodes under `webview` nodes. Default `prune`. */
  readonly webContent?: 'prune' | 'include';
  readonly settle?: Settle;
}

/**
 * Options for finding elements (protocol `element.find`).
 *
 * @example
 * ```ts
 * import type { FindOptions } from '@prismtest/core';
 *
 * const opts: FindOptions = { max: 5, ancestors: true, settle: { maxWaitMs: 300, quietMs: 50 } };
 * ```
 */
export interface FindOptions extends CallOptions {
  /** Search only below this node. */
  readonly scope?: NodeRef;
  /** Maximum matches returned. Default 20. */
  readonly max?: number;
  /** Include each match's ancestor chain. */
  readonly ancestors?: boolean;
  readonly settle?: Settle;
}

/**
 * Options for waiting until the UI is idle.
 *
 * @example
 * ```ts
 * import type { WaitForIdleOptions } from '@prismtest/core';
 *
 * const opts: WaitForIdleOptions = { maxWaitMs: 1_000, quietMs: 100 };
 * ```
 */
export interface WaitForIdleOptions extends CallOptions {
  readonly maxWaitMs: number;
  readonly quietMs?: number;
}

/**
 * A live connection to one browser page, app or device, implemented by every
 * UI driver (web, Android, iOS, cloud). Core builds the unified API (locators,
 * auto-wait, `expect`) on top of it; tests do not call it directly.
 *
 * **Contract**
 *
 * - All coordinates are DIP; all trees are normalised (protocol.md §2).
 * - Every method rejects with a `PrismError` carrying a protocol error
 *   code (protocol.md §6.3), never with a bare `Error`.
 * - Drivers run checks once and never retry or wait beyond `settle`; retry
 *   policy (auto-wait) belongs to core.
 * - **Concurrency.** A driver serialises calls per session: a call made while
 *   another is running waits for it, inside its own `timeoutMs`. An agent
 *   driver that gets `busy` polls `GET /v1/health` until `running` is null
 *   and then retries, all within the call's `timeoutMs` (protocol.md §4.2,
 *   §6.3), so `busy` never reaches core; if the budget runs out, the call
 *   rejects with `timeout`.
 * - **Closing.** `close()` does not wait for queued calls: calls still
 *   running or waiting when it is called reject with `cancelled` (an agent
 *   driver sends `session.stop`, which cancels the running command). Calls
 *   made after `close()` reject with `session-not-found`. `close()` itself
 *   resolves once the session is released, and calling it again is a no-op.
 * - Required members are what phase 0 needs. Optional members are features a
 *   driver may not offer yet or at all; when one is missing, core falls back
 *   (for example `find` → `tree` + host-side matching) or fails with
 *   `unsupported` naming the feature. A present method may still reject with
 *   `unsupported` for particular inputs (for example a `css` locator on a
 *   native context).
 *
 * @example
 * ```ts
 * import type { DriverSession } from '@prismtest/core';
 *
 * async function tapSignIn(session: DriverSession): Promise<void> {
 *   const snapshot = await session.tree();
 *   const button = snapshot.root.children[0]; // the locator engine (P0-04) does this properly
 *   if (button === undefined) return;
 *   await session.tap(
 *     { node: { snapshotId: snapshot.snapshotId, nodeId: button.id } },
 *     { checks: { visible: true, enabled: true, onScreen: true, unobscured: true, stableMs: 50 } },
 *   );
 * }
 * ```
 */
export interface DriverSession {
  /** Session, device and (for agent drivers) protocol details. */
  readonly info: SessionInfo;
  /** Capabilities this session supports (see `KNOWN_CAPABILITIES`). */
  readonly capabilities: ReadonlySet<Capability>;

  /**
   * Captures the normalised UI tree.
   *
   * @example
   * ```ts
   * const snapshot = await session.tree({ settle: { maxWaitMs: 200, quietMs: 50 } });
   * ```
   */
  readonly tree: (options?: TreeOptions) => Promise<UiSnapshot>;

  /**
   * Taps (clicks on web) a target, after the requested one-shot checks.
   *
   * @example
   * ```ts
   * await session.tap({ node: ref }, { checks: { visible: true, enabled: true } });
   * ```
   */
  readonly tap: (target: Target, options?: ActionOptions) => Promise<ActionResult>;

  /**
   * Captures the screen (native) or viewport (web).
   *
   * @example
   * ```ts
   * const shot = await session.screenshot({ format: 'png' });
   * ```
   */
  readonly screenshot: (options?: ScreenshotOptions) => Promise<Screenshot>;

  /**
   * Ends the session and releases the device or browser. In-flight and
   * queued calls reject with `cancelled`; later calls reject with
   * `session-not-found`. Safe to call twice.
   *
   * @example
   * ```ts
   * await session.close();
   * ```
   */
  readonly close: (options?: CallOptions) => Promise<void>;

  /**
   * Resolves a locator in the driver (agent-side on native, browser-side for
   * `css`/`xpath` on web). Missing, or rejecting with `unsupported`, means
   * core resolves on a {@link DriverSession.tree} snapshot instead, except for
   * `css` and web `xpath`, which only the browser can evaluate.
   *
   * Required for a `css` or `xpath` locator in every `web:*` context the
   * driver exposes, including web contexts of hybrid apps (protocol.md §3.2,
   * revision 5); otherwise optional until the agent advertises `find.agent`. No match rejects with `element-not-found`, as on the wire;
   * core's `findElements` turns that into an empty result.
   *
   * @example
   * ```ts
   * const result = await session.find?.({ kind: 'testId', value: 'sign_in' }, { ancestors: true });
   * ```
   */
  readonly find?: (locator: ResolvedLocator, options?: FindOptions) => Promise<FindResult>;

  /**
   * Types text into the target, or into the focused element when `target` is
   * `undefined`. Rejects with `not-interactable` reason `not-editable`
   * (not retryable) when the target, or the focused element, is not a text
   * field; with reason `disabled` (`details.readOnly: true` when read-only)
   * for a text field that cannot take input now; and with `element-not-found`
   * (`details.focused: null`, retryable) when there is no target and nothing
   * has focus yet (protocol.md §7.4).
   *
   * @example
   * ```ts
   * await session.type?.({ node: emailRef }, 'ada@example.com', { mode: 'replace' });
   * ```
   */
  readonly type?: (
    target: Target | undefined,
    text: string,
    options?: TypeOptions,
  ) => Promise<TypeResult>;

  /**
   * Opens a URL in the current page (web sessions). Rejects with
   * `navigation-failed` (not retryable, `details.url` masked with `maskUrl`,
   * `details.errorText`) when the page cannot be loaded because of a network
   * or load failure, and with `invalid-request` for a malformed URL
   * (protocol.md §6.3). A download or a 204/205 response is not a failure.
   *
   * @example
   * ```ts
   * await session.navigate?.('https://example.com/login');
   * ```
   */
  readonly navigate?: (url: string, options?: CallOptions) => Promise<void>;

  /**
   * Double-taps a target.
   *
   * @example
   * ```ts
   * await session.doubleTap?.({ node: imageRef });
   * ```
   */
  readonly doubleTap?: (target: Target, options?: ActionOptions) => Promise<ActionResult>;

  /**
   * Moves the pointer over a target without pressing (web only; there is no
   * agent command, so native drivers leave it out). Runs the same one-shot
   * checks as `tap`.
   *
   * @example
   * ```ts
   * await session.hover?.({ locator: { kind: 'role', role: 'menuitem', name: { text: 'Account' } } });
   * ```
   */
  readonly hover?: (target: Target, options?: ActionOptions) => Promise<ActionResult>;

  /**
   * Presses and holds a target.
   *
   * @example
   * ```ts
   * await session.longPress?.({ node: rowRef }, { durationMs: 1_000 });
   * ```
   */
  readonly longPress?: (target: Target, options?: LongPressOptions) => Promise<ActionResult>;

  /**
   * Clears an editable target.
   *
   * @example
   * ```ts
   * await session.clear?.({ node: searchRef });
   * ```
   */
  readonly clear?: (target: Target, options?: ElementActionOptions) => Promise<ActionResult>;

  /**
   * Sets a slider, spin button or picker wheel: a number for ranges, a string
   * for picker values.
   *
   * @example
   * ```ts
   * await session.setValue?.({ node: volumeRef }, 0.5);
   * ```
   */
  readonly setValue?: (
    target: Target,
    value: number | string,
    options?: ElementActionOptions,
  ) => Promise<ActionResult>;

  /**
   * Swipes on a target, from a point target, or across the screen when
   * `target` is `undefined`.
   *
   * @example
   * ```ts
   * await session.swipe?.({ node: carouselRef }, { direction: 'left' });
   * ```
   */
  readonly swipe?: (target: Target | undefined, options: SwipeOptions) => Promise<ActionResult>;

  /**
   * Scrolls a container, optionally until a locator matches an on-screen node.
   *
   * @example
   * ```ts
   * await session.scroll?.({ node: listRef }, { direction: 'down', until: { kind: 'text', text: 'Order #1041' } });
   * ```
   */
  readonly scroll?: (target: Target, options: ScrollOptions) => Promise<ScrollResult>;

  /**
   * Scrolls the nearest scrollable ancestor until the target is on screen.
   *
   * @example
   * ```ts
   * await session.scrollIntoView?.({ node: ref });
   * ```
   */
  readonly scrollIntoView?: (
    target: Target,
    options?: ScrollIntoViewOptions,
  ) => Promise<ScrollIntoViewResult>;

  /**
   * Drags from one target to another.
   *
   * @example
   * ```ts
   * await session.drag?.({ node: cardRef }, { point: { x: 300, y: 100 } });
   * ```
   */
  readonly drag?: (from: Target, to: Target, options?: DragOptions) => Promise<ActionResult>;

  /**
   * Pinches on a target, or on the screen centre when `target` is `undefined`.
   *
   * @example
   * ```ts
   * await session.pinch?.({ node: mapRef }, { scale: 2 });
   * ```
   */
  readonly pinch?: (target: Target | undefined, options: PinchOptions) => Promise<ActionResult>;

  /**
   * Presses a key.
   *
   * @example
   * ```ts
   * await session.pressKey?.('enter');
   * ```
   */
  readonly pressKey?: (key: Key, options?: CallOptions) => Promise<void>;

  /**
   * Presses the system back button (Android) or goes back in history (web).
   *
   * @example
   * ```ts
   * await session.back?.();
   * ```
   */
  readonly back?: (options?: CallOptions) => Promise<void>;

  /**
   * Goes to the home screen (native).
   *
   * @example
   * ```ts
   * await session.home?.();
   * ```
   */
  readonly home?: (options?: CallOptions) => Promise<void>;

  /**
   * Returns the topmost node at a point, for "obscured by …" diagnostics.
   *
   * @example
   * ```ts
   * const top = await session.hitTest?.({ x: 180, y: 524 });
   * ```
   */
  readonly hitTest?: (point: Point, options?: CallOptions) => Promise<HitTestResult>;

  /**
   * Waits until the UI is quiet, up to `maxWaitMs`. Not settled is not an error.
   *
   * @example
   * ```ts
   * const idle = await session.waitForIdle?.({ maxWaitMs: 1_000, quietMs: 100 });
   * ```
   */
  readonly waitForIdle?: (options: WaitForIdleOptions) => Promise<Idle>;

  /**
   * Reads the cookies of the browser (web) or WebView cookie store, for
   * example to hand a UI login to API calls (API-8). Partitioned (CHIPS)
   * cookies are left out. Never an agent command: browser drivers implement
   * it, and in a hybrid app the web backend attached to the WebView reads
   * the WebView's store (protocol 1.1 `cookies.get`, §4.5.2, §7.5; Android
   * in P1-40, iOS in phase 2). Native-only drivers leave it out, and core
   * fails with `unsupported` when it is missing.
   *
   * @param filter - Which cookies to return (see {@link CookieFilter}); every cookie when absent.
   *   An invalid filter rejects with `invalid-request` (drivers check it with `compileCookieFilter`).
   *
   * @example
   * ```ts
   * const cookies = await session.getCookies?.({ urls: ['http://localhost:3000/'] });
   * ```
   */
  readonly getCookies?: (filter?: CookieFilter) => Promise<readonly SessionCookie[]>;

  /**
   * Adds cookies to the browser (web) or WebView cookie store, replacing
   * cookies with the same name, domain, host-only flag and path, for example
   * to sign the UI in with an API session (API-8). Pages see them on their
   * next request; navigate or reload afterwards. Browser and hybrid WebView
   * stores, through the web backend, like {@link DriverSession.getCookies}.
   *
   * Contract, all or nothing: when the call resolves, the store holds every
   * cookie as given (except ones whose `expires` is already past: those
   * remove the matching stored cookie). When any cookie would not be stored,
   * the call rejects with `invalid-request` naming the cookie and field
   * (never the value) and leaves the store as it was. Drivers check each
   * cookie with `checkSessionCookie` first (types; `SameSite=None`,
   * `__Secure-` and `__Host-` rules), and must also catch a cookie the store
   * drops for a reason they did not check (for example by reading the store
   * back and undoing the batch), because browser stores drop cookies
   * silently. An undo touches only cookies the batch could have changed, so
   * cookies the page sets or removes meanwhile are kept.
   *
   * Not atomic against `timeout` or `cancelled`: a call stopped while the
   * driver is writing or undoing can leave part of the batch stored. Read
   * the store back (`getCookies`) or clear it before relying on it after
   * such a rejection.
   *
   * Masking: drivers pass the cookies they are given here or return from
   * `getCookies` to core's `registerCookieSecrets`, so reports show every
   * value as `***` whatever its length: plausibly secret values (16
   * characters or more, or 8 or more under a secret-looking name) anywhere,
   * shorter ones where they follow their name (`consent=***`). Cookie objects
   * a driver returns should go through `hideCookieValueInInspect`.
   * Error messages name cookies, never values.
   *
   * @example
   * ```ts
   * await session.setCookies?.([{ name: 'sid', value: token, domain: 'localhost', httpOnly: true }]);
   * ```
   */
  readonly setCookies?: (cookies: readonly SessionCookie[], options?: CallOptions) => Promise<void>;

  /**
   * Removes cookies from the browser (web) or WebView cookie store: the ones
   * the filter selects, or every cookie (partitioned ones included) when
   * there is no filter. Browser and hybrid WebView stores, through the web
   * backend, like {@link DriverSession.getCookies}.
   *
   * @example
   * ```ts
   * await session.clearCookies?.({ domain: 'example.com' });
   * ```
   */
  readonly clearCookies?: (filter?: CookieFilter) => Promise<void>;

  // Phase 1 members (P1-01, driver-interface.md §4, "Phase 1 members"). All optional: a driver
  // with only the phase 0 members still implements DriverSession, and core
  // answers `unsupported` naming the member (`requireSessionMember`).

  /**
   * Installs an app package on the device, or updates the installed app with
   * the same ID, keeping its data (CORE-8). Host tool, not a protocol
   * command: Android `adb install -r`, iOS simulator `simctl install`.
   *
   * Rejects with `invalid-request` (`details.path`) when the file is missing
   * or is not an app package for this platform, and with `invalid-request`
   * (`details.installer`: the platform's error, such as
   * `INSTALL_FAILED_UPDATE_INCOMPATIBLE`) when the platform refuses it; the
   * message says how to fix it (for example uninstall first).
   *
   * @param path - Host path of the `.apk` (Android) or `.app` / `.ipa` (iOS).
   * @returns The ID (and version, when readable) of the installed app.
   *
   * @example
   * ```ts
   * const installed = await session.installApp?.('build/app-debug.apk');
   * console.log(installed?.id); // 'com.example.shop'
   * ```
   */
  readonly installApp?: (path: string, options?: CallOptions) => Promise<InstalledApp>;

  /**
   * Removes an app and its data (CORE-8). Host tool (`adb uninstall`,
   * `simctl uninstall`). Resolves when the app is not installed, so setup
   * code can call it unconditionally.
   *
   * @example
   * ```ts
   * await session.uninstallApp?.('com.example.shop');
   * ```
   */
  readonly uninstallApp?: (id: string, options?: CallOptions) => Promise<void>;

  /**
   * Stops an app and deletes its data, caches and granted runtime
   * permissions, leaving it installed (CORE-8). Host tool (Android
   * `pm clear`). Rejects with `app-not-running` (`details.state:
   * 'notInstalled'`) when the app is not installed, and with `unsupported`
   * where the platform cannot do it without the app package (iOS devices).
   *
   * @example
   * ```ts
   * await session.clearAppData?.('com.example.shop');
   * ```
   */
  readonly clearAppData?: (id: string, options?: CallOptions) => Promise<void>;

  /**
   * Puts an app back in its just-installed state: stops it, clears its data
   * (as {@link DriverSession.clearAppData}; on iOS this may reinstall the
   * package the session installed) and, unless `relaunch: false`, launches it
   * again (CORE-8). Same errors as `clearAppData` and `launchApp`.
   *
   * @example
   * ```ts
   * await session.resetApp?.('com.example.shop');
   * ```
   */
  readonly resetApp?: (id: string, options?: ResetAppOptions) => Promise<void>;

  /**
   * Launches an app with arguments, environment or a deep link, or brings it
   * to the foreground (protocol `app.launch`, CORE-8). `coldStart: true`
   * stops it first. Rejects with `app-not-running` when the app cannot be
   * brought up (`details.state: 'notInstalled'` when it is not installed;
   * the message suggests `installApp`), `app-crashed` when it dies during
   * launch, `invalid-request` for a malformed deep link (masked with
   * `maskUrl`), and `timeout` (not retryable: the app may have started).
   *
   * @example
   * ```ts
   * await session.launchApp?.({ id: 'com.example.shop', deepLink: 'shop://orders/1041', coldStart: true });
   * ```
   */
  readonly launchApp?: (app: AppLaunch, options?: CallOptions) => Promise<LaunchAppResult>;

  /**
   * Stops an app (protocol `app.terminate`, CORE-8). Resolves when the app
   * is not running or not installed, so teardown code can call it
   * unconditionally.
   *
   * @example
   * ```ts
   * await session.terminateApp?.('com.example.shop');
   * ```
   */
  readonly terminateApp?: (id: string, options?: CallOptions) => Promise<void>;

  /**
   * Reports whether an app is installed, running and in front (protocol
   * `app.state`, CORE-8): one of `KNOWN_APP_STATES`, or a state from a
   * newer agent (open string). Changes nothing, so a `timeout` is retryable.
   *
   * @example
   * ```ts
   * const state = await session.appState?.('com.example.shop');
   * if (state === 'background') await session.launchApp?.({ id: 'com.example.shop' });
   * ```
   */
  readonly appState?: (id: string, options?: CallOptions) => Promise<AppState>;

  /**
   * Starts recording the screen to a video file on the host (CORE-9). Host
   * tool: Android `adb shell screenrecord` (segments chained past its
   * 3-minute limit), iOS simulator `simctl io recordVideo`. One recording at
   * a time: starting a second rejects with `invalid-request`. `close()`
   * stops a running recording and deletes its file; call
   * {@link DriverSession.stopRecording} first to keep it, or
   * {@link DriverSession.abortRecording} to discard it earlier.
   *
   * @example
   * ```ts
   * await session.startRecording?.({ path: 'test-results/checkout.mp4' });
   * ```
   */
  readonly startRecording?: (options?: RecordingOptions) => Promise<void>;

  /**
   * Stops the running recording (or the one that stopped at `maxDurationMs`)
   * and resolves once the video file is complete on the host. Rejects with
   * `invalid-request` when no recording was started.
   *
   * @example
   * ```ts
   * const video = await session.stopRecording?.();
   * ```
   */
  readonly stopRecording?: (options?: CallOptions) => Promise<Recording>;

  /**
   * Stops the running recording and deletes what was written, without
   * pulling the video to the host (CORE-9). For recordings kept only when a
   * test fails (P1-35): a passing test aborts instead of stopping. Resolves
   * when no recording is running, so teardown code can call it
   * unconditionally.
   *
   * @example
   * ```ts
   * if (testPassed) await session.abortRecording?.();
   * else attach(await session.stopRecording!());
   * ```
   */
  readonly abortRecording?: (options?: CallOptions) => Promise<void>;

  /**
   * Reports whether the software keyboard is shown, and where (protocol
   * `keyboard.state`). Changes nothing, so a `timeout` is retryable.
   *
   * @example
   * ```ts
   * const kb = await session.keyboardState?.();
   * if (kb?.shown === true) console.log(kb.bounds);
   * ```
   */
  readonly keyboardState?: (options?: CallOptions) => Promise<KeyboardState>;

  /**
   * Hides the software keyboard (protocol `keyboard.hide`). Auto-wait calls
   * it for `not-interactable` reason `keyboard-covering` (protocol.md §9.3).
   * Android presses BACK only if the keyboard is shown just before; iOS taps
   * the keyboard's dismiss or return key, and rejects with `unsupported` when
   * it has none.
   *
   * @example
   * ```ts
   * const { hidden } = (await session.hideKeyboard?.()) ?? { hidden: false };
   * ```
   */
  readonly hideKeyboard?: (options?: CallOptions) => Promise<HideKeyboardResult>;

  /**
   * Selects options of a select element (CORE-4): a web `<select>`, or a
   * native picker the driver can set directly. An array selects exactly those
   * options in a multi-select (others are deselected); more than one option
   * for a single select rejects with `invalid-request`.
   *
   * Rejects with `element-not-found` (retryable; `details.option` and
   * `details.options`, the first 20 labels) when no option matches yet;
   * `not-interactable` reason `disabled` when the element or the option
   * (`details.option`) is disabled; and `unsupported` when the target is not
   * a select element this driver can set (for example a custom dropdown), so
   * core can fall back to tapping the field and then the option, as it does
   * when the member is missing on native platforms (protocol.md §7.1).
   *
   * @example
   * ```ts
   * const { selected } = await session.select!({ node: countryRef }, { label: 'United Kingdom' });
   * ```
   */
  readonly select?: (
    target: Target,
    option: SelectOption | readonly SelectOption[],
    options?: ElementActionOptions,
  ) => Promise<SelectResult>;

  /**
   * Lists the contexts of the session (HYB-1): `native` for app sessions,
   * and one `web:*` context per page, WebView page or frame. Agent drivers
   * join the agent's `context.list` with the web backend's targets
   * (protocol.md §2.8, §4.5); WebViews without a web target come back in
   * `uninspectable` with the reason. Changes nothing, so a `timeout` is
   * retryable.
   *
   * @example
   * ```ts
   * const { contexts } = await session.listContexts!();
   * const web = contexts.filter((c) => c.kind === 'web');
   * ```
   */
  readonly listContexts?: (options?: CallOptions) => Promise<ContextList>;

  /**
   * Attaches to one context and returns a session scoped to it (HYB-3): its
   * `tree`, `find` and actions work inside that context, and its nodes carry
   * that `context`. In hybrid apps, actions are still injected natively
   * (protocol.md §4.5, D7). The scoped session's `close()` detaches only;
   * closing this session closes every scoped one. Attaching an attached
   * context returns the same scoped session; `native` returns this session.
   * Rejects with `context-not-found` (retryable: WebViews appear late) when
   * the context is not, or no longer, listed.
   *
   * @example
   * ```ts
   * const checkout = await session.attachContext!('web:9A3F');
   * await checkout.find?.({ kind: 'css', selector: '#pay' });
   * ```
   */
  readonly attachContext?: (id: ContextId, options?: CallOptions) => Promise<DriverSession>;

  /**
   * Subscribes to session events (protocol.md §8): `app.crashed`,
   * `app.stateChanged`, `webview.created`, `webview.destroyed`,
   * `agent.warning`. Returns a function that unsubscribes. Events arrive in
   * order; after a reconnect the driver replays missed events, and reports
   * lost ones as `agent.warning` with `code: 'event-gap'` (`source: 'host'`).
   * Unknown event names are dropped. No events arrive after `close()`.
   * Events are hints: core never relies on an event alone for correctness.
   *
   * @example
   * ```ts
   * const off = session.onEvent?.((event) => {
   *   if (event.name === 'app.crashed') console.error(event.data.log);
   * });
   * off?.();
   * ```
   */
  readonly onEvent?: (listener: DriverEventListener) => () => void;
}

/**
 * A UI driver: a factory for {@link DriverSession}s on one or more platforms.
 * Web, Android, iOS and cloud drivers each export one; core's `launch()`
 * (CORE-1) picks a driver from the config and calls {@link Driver.launch}.
 *
 * @typeParam TOptions - Driver-specific launch options, merged with
 * {@link DriverLaunchOptions}.
 *
 * @example
 * ```ts
 * import type { Driver, DriverSession } from '@prismtest/core';
 *
 * interface ChromiumOptions {
 *   executablePath?: string;
 * }
 *
 * declare const chromium: Driver<ChromiumOptions>;
 *
 * const session: DriverSession = await chromium.launch({ headless: true, executablePath: '/usr/bin/chromium' });
 * await session.navigate?.('https://example.com');
 * await session.close();
 * ```
 */
export interface Driver<TOptions extends object = Record<never, never>> {
  /** Package-style name, for example `@prismtest/web`. Shown in reports and errors. */
  readonly name: string;
  /** Platforms this driver can start sessions on. */
  readonly platforms: readonly Platform[];
  /**
   * The driver-specific launch options it accepts (launch.md §9). With it,
   * `launch()` and the config's `use` reject unknown keys with a "did you
   * mean" and wrong types; without it, any key is passed through.
   */
  readonly options?: DriverOptionsSchema;
  /**
   * Starts a session. Rejects with a `PrismError`, for example
   * `version-mismatch`, `app-not-running` or `timeout`, whose message says how
   * to fix the setup.
   *
   * @example
   * ```ts
   * const session = await driver.launch({ app: { id: 'com.example.shop' } });
   * ```
   */
  readonly launch: (options?: DriverLaunchOptions & TOptions) => Promise<DriverSession>;
}
