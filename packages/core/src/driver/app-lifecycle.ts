import type { CallOptions } from './actions.js';
import type { OpenString } from './open-string.js';

/**
 * App states defined by protocol 1.0 (`app.state`, `app.stateChanged`).
 *
 * @example
 * ```ts
 * import { KNOWN_APP_STATES } from '@prismtest/core';
 *
 * KNOWN_APP_STATES; // ['notInstalled', 'notRunning', 'background', 'foreground']
 * ```
 */
export const KNOWN_APP_STATES = ['notInstalled', 'notRunning', 'background', 'foreground'] as const;

/**
 * An app state this version of core knows.
 *
 * @example
 * ```ts
 * import type { KnownAppState } from '@prismtest/core';
 *
 * const s: KnownAppState = 'foreground';
 * ```
 */
export type KnownAppState = (typeof KNOWN_APP_STATES)[number];

/**
 * The state of an app on the device. Open: a newer agent may report states
 * this version does not know (protocol.md §5.2 rule 3).
 *
 * @example
 * ```ts
 * import type { AppState } from '@prismtest/core';
 *
 * const running = (s: AppState) => s === 'foreground' || s === 'background';
 * ```
 */
export type AppState = OpenString<KnownAppState>;

/**
 * Options for `DriverSession.installApp`.
 *
 * @example
 * ```ts
 * import type { InstallAppOptions } from '@prismtest/core';
 *
 * const opts: InstallAppOptions = { grantPermissions: true, timeoutMs: 120_000 };
 * ```
 */
export interface InstallAppOptions extends CallOptions {
  /** Android: grant every runtime permission the manifest asks for (`adb install -g`). Default `false`. */
  readonly grantPermissions?: boolean;
  /**
   * Allow installing an older version over a newer one (Android `-d`).
   * Default `false`, so a downgrade rejects with `install-failed`.
   */
  readonly allowDowngrade?: boolean;
}

/**
 * Result of `DriverSession.installApp`.
 *
 * @example
 * ```ts
 * import type { InstallAppResult } from '@prismtest/core';
 *
 * const r: InstallAppResult = { appId: 'com.example.shop', version: '2.4.0' };
 * ```
 */
export interface InstallAppResult {
  /** Android package name or iOS bundle ID read from the installed file. */
  readonly appId: string;
  /** Version name (Android) or short version string (iOS), when known. */
  readonly version?: string;
}

/**
 * Options for `DriverSession.launchApp` (protocol `app.launch`).
 *
 * @example
 * ```ts
 * import type { AppLaunchOptions } from '@prismtest/core';
 *
 * const coldDemo: AppLaunchOptions = { args: ['--demo'], coldStart: true };
 * const order: AppLaunchOptions = { deepLink: 'shop://orders/1041' };
 * ```
 */
export interface AppLaunchOptions extends CallOptions {
  /** Android only: the activity to start, for example `.MainActivity`. */
  readonly activity?: string;
  /** Launch arguments (Android intent extras as `--es` pairs are driver-specific; iOS `launchArguments`). */
  readonly args?: readonly string[];
  /** Environment variables (iOS `launchEnvironment`; Android ignores them and says so in a warning). */
  readonly env?: Readonly<Record<string, string>>;
  /** Open this URL in the app instead of its launcher screen. */
  readonly deepLink?: string;
  /** Stop the app first if it is running. Default `false` (bring it to the front). */
  readonly coldStart?: boolean;
}

/**
 * Result of `DriverSession.launchApp`.
 *
 * @example
 * ```ts
 * import type { AppLaunchResult } from '@prismtest/core';
 *
 * const r: AppLaunchResult = { pid: 4211, launchMs: 812 };
 * ```
 */
export interface AppLaunchResult {
  readonly pid?: number;
  /** Time until the first frame was drawn, when the platform reports it. */
  readonly launchMs?: number;
}

/**
 * Options for `DriverSession.resetApp`.
 *
 * @example
 * ```ts
 * import type { ResetAppOptions } from '@prismtest/core';
 *
 * const fresh: ResetAppOptions = { deepLink: 'shop://welcome' };
 * const wipeOnly: ResetAppOptions = { relaunch: false };
 * ```
 */
export interface ResetAppOptions extends AppLaunchOptions {
  /** Launch the app again after clearing it. Default `true`. */
  readonly relaunch?: boolean;
}
