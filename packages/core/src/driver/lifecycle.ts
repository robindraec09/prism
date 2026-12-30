import type { CallOptions } from './actions.js';
import type { AppSpec } from './driver.js';
import type { OpenString } from './open-string.js';

/**
 * App states defined by protocol 1.0 (`app.state`, event `app.stateChanged`,
 * protocol.md §7.1, §8).
 *
 * @example
 * ```ts
 * import { KNOWN_APP_STATES } from '@prismtest/core';
 *
 * KNOWN_APP_STATES.includes('foreground'); // true
 * ```
 */
export const KNOWN_APP_STATES = ['notInstalled', 'notRunning', 'background', 'foreground'] as const;

/**
 * An app state defined by protocol 1.0.
 *
 * @example
 * ```ts
 * import type { KnownAppState } from '@prismtest/core';
 *
 * const state: KnownAppState = 'background';
 * ```
 */
export type KnownAppState = (typeof KNOWN_APP_STATES)[number];

/**
 * An app state. Open string: drivers pass through states from newer agents.
 *
 * @example
 * ```ts
 * import type { AppState } from '@prismtest/core';
 *
 * const isUp = (s: AppState) => s === 'foreground' || s === 'background';
 * ```
 */
export type AppState = OpenString<KnownAppState>;

/**
 * Result of {@link DriverSession.installApp}: the app that is now installed.
 *
 * @example
 * ```ts
 * import type { InstalledApp } from '@prismtest/core';
 *
 * const shop: InstalledApp = { id: 'com.example.shop', version: '2.4.1' };
 * ```
 */
export interface InstalledApp {
  /** Android package name or iOS bundle ID, read from the installed package. */
  readonly id: string;
  /** Version name (Android `versionName`, iOS `CFBundleShortVersionString`), when the driver can read it. */
  readonly version?: string;
}

/**
 * What {@link DriverSession.launchApp} starts (protocol `app.launch`): the
 * app of {@link AppSpec} plus a deep link and a cold-start flag.
 *
 * @example
 * ```ts
 * import type { AppLaunch } from '@prismtest/core';
 *
 * const fresh: AppLaunch = { id: 'com.example.shop', args: ['--demo'], coldStart: true };
 * const order: AppLaunch = { id: 'com.example.shop', deepLink: 'shop://orders/1041' };
 * ```
 */
export interface AppLaunch extends AppSpec {
  /**
   * Open this URL in the app (Android: an `ACTION_VIEW` intent for the
   * package; iOS: `openURL`). Masked with `maskUrl` in errors and reports.
   */
  readonly deepLink?: string;
  /**
   * Stop the app first if it is running, so it starts from scratch. Default
   * `false`: a running app is brought to the foreground (and handed the deep
   * link, if any).
   */
  readonly coldStart?: boolean;
}

/**
 * Result of {@link DriverSession.launchApp} (protocol `app.launch`).
 *
 * @example
 * ```ts
 * import type { LaunchAppResult } from '@prismtest/core';
 *
 * const r: LaunchAppResult = { pid: 4211, launchMs: 812 };
 * ```
 */
export interface LaunchAppResult {
  /** Process ID of the launched app, when the platform reports it. */
  readonly pid?: number;
  /** Time from the launch request until the app reported its first frame, when measured. */
  readonly launchMs?: number;
}

/**
 * Options for {@link DriverSession.resetApp}.
 *
 * @example
 * ```ts
 * import type { ResetAppOptions } from '@prismtest/core';
 *
 * const leaveStopped: ResetAppOptions = { relaunch: false, timeoutMs: 30_000 };
 * ```
 */
export interface ResetAppOptions extends CallOptions {
  /**
   * Launch the app again after clearing it. Default `true`. The relaunch uses
   * the session's {@link AppSpec} when `id` is the session's app, else `{ id }`.
   */
  readonly relaunch?: boolean;
}
