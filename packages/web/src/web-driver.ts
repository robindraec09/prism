import {
  PrismError,
  type Driver,
  type DriverLaunchOptions,
  type DriverOptionsSchema,
  type DriverSession,
} from '@prismtest/core';

import { chromium, type ChromiumLaunchOptions } from './driver.js';
import { firefox, type FirefoxLaunchOptions } from './firefox-driver.js';

/**
 * The browsers the `web` driver can launch.
 *
 * @example
 * ```ts
 * import type { WebBrowser } from '@prismtest/web';
 *
 * const browser: WebBrowser = 'firefox';
 * ```
 */
export type WebBrowser = 'chromium' | 'firefox';

/**
 * Options of the `web` driver: `browser` picks the driver, and the other keys go to it.
 * Options only one browser has (Chromium's `noSandbox`, Firefox's `prefs`) are refused for
 * the other one.
 *
 * @example
 * ```ts
 * import type { WebLaunchOptions } from '@prismtest/web';
 *
 * const use: WebLaunchOptions = { browser: 'firefox', viewport: { width: 1280, height: 720 } };
 * ```
 */
export interface WebLaunchOptions extends ChromiumLaunchOptions, FirefoxLaunchOptions {
  /** The browser to launch. Default `chromium`. */
  readonly browser?: WebBrowser;
}

const DRIVERS = { chromium, firefox } as const;

function schemaOf(driver: Driver<never>): DriverOptionsSchema {
  return driver.options ?? {};
}

const WEB_OPTIONS: DriverOptionsSchema = {
  ...schemaOf(chromium as Driver<never>),
  ...schemaOf(firefox as Driver<never>),
  browser: { type: { enum: ['chromium', 'firefox'] }, example: "browser: 'firefox'" },
};

/**
 * Creates the `web` driver: Chromium by default, Firefox with `browser: 'firefox'` (WEB-1,
 * WEB-2). It is what the platform name `web` launches, so a config can switch browsers
 * without changing platform: `use: { platform: 'web', browser: 'firefox' }`. The session is
 * the chosen driver's own.
 *
 * @returns A `Driver` for platform `web`.
 *
 * @example
 * ```ts
 * import { createWebDriver } from '@prismtest/web';
 *
 * const session = await createWebDriver().launch({ browser: 'firefox', headless: true });
 * await session.close();
 * ```
 */
export function createWebDriver(): Driver<WebLaunchOptions> {
  return {
    name: '@prismtest/web',
    platforms: ['web'],
    options: WEB_OPTIONS,
    launch: (options) => launchWeb(options ?? {}),
  };
}

/**
 * The `web` driver. See {@link createWebDriver}.
 *
 * @example
 * ```ts
 * import { launch, registerDriver } from '@prismtest/core';
 * import { web } from '@prismtest/web';
 *
 * registerDriver('web', web);
 * const app = await launch({ platform: 'web', browser: 'firefox' });
 * await app.close();
 * ```
 */
export const web: Driver<WebLaunchOptions> = createWebDriver();

function launchWeb(options: DriverLaunchOptions & WebLaunchOptions): Promise<DriverSession> {
  const { browser = 'chromium', ...rest } = options;
  const driver: Driver<never> | undefined = (DRIVERS as Record<string, Driver<never> | undefined>)[
    browser
  ];
  if (driver === undefined) {
    return Promise.reject(
      new PrismError({
        code: 'invalid-request',
        message: `browser must be 'chromium' or 'firefox', but got ${JSON.stringify(browser)}.`,
        details: { param: 'browser' },
      }),
    );
  }
  const own = schemaOf(driver);
  const foreign = Object.keys(WEB_OPTIONS).filter(
    (key) =>
      key !== 'browser' && !(key in own) && (rest as Record<string, unknown>)[key] !== undefined,
  );
  if (foreign.length > 0) {
    const other = browser === 'firefox' ? 'Chromium' : 'Firefox';
    return Promise.reject(
      new PrismError({
        code: 'invalid-request',
        message: `${foreign.map((key) => `\`${key}\``).join(', ')} ${foreign.length === 1 ? 'is a' : 'are'} ${other} option${foreign.length === 1 ? '' : 's'}, but browser is '${browser}'. Remove ${foreign.length === 1 ? 'it' : 'them'}, or set browser to '${other.toLowerCase()}'.`,
        details: { param: foreign[0], browser },
      }),
    );
  }
  return (driver as Driver<object>).launch(rest);
}
