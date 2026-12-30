import {
  PrismError,
  type Driver,
  type DriverLaunchOptions,
  type DriverOptionSpec,
  type DriverOptionType,
  type DriverSession,
} from '@prismtest/core';

import { CHROMIUM_OPTIONS, chromium, type ChromiumLaunchOptions } from './driver.js';
import { FIREFOX_OPTIONS, firefox, type FirefoxLaunchOptions } from './firefox.js';

/**
 * The browsers of the `web` platform. `chromium` (the default) also covers Chrome and Edge.
 *
 * @example
 * ```ts
 * import type { WebBrowser } from '@prismtest/web';
 *
 * const browser: WebBrowser = 'firefox';
 * ```
 */
export type WebBrowser = 'chromium' | 'firefox';

const BROWSERS: readonly WebBrowser[] = ['chromium', 'firefox'];

/**
 * Launch options of the `web` platform: `browser` picks the driver, and the options of
 * {@link ChromiumLaunchOptions} and {@link FirefoxLaunchOptions} are passed to it. An option
 * only the other browser takes (`noSandbox` with Firefox, `prefs` with Chromium) is refused.
 *
 * @example
 * ```ts
 * // prism.config.ts
 * import { defineConfig } from 'prismtest';
 *
 * export default defineConfig({ use: { platform: 'web', browser: 'firefox', headless: true } });
 * ```
 */
export interface WebLaunchOptions extends ChromiumLaunchOptions, FirefoxLaunchOptions {
  /** Which browser to launch. Default `chromium`. */
  readonly browser?: WebBrowser;
}

type Schema = Readonly<Record<string, DriverOptionType | DriverOptionSpec>>;

const chromiumOptions: Schema = CHROMIUM_OPTIONS;
const firefoxOptions: Schema = FIREFOX_OPTIONS;

/** The keys one browser's driver declares and the other's does not. */
const onlyIn = (a: Schema, b: Schema): string[] => Object.keys(a).filter((key) => !(key in b));

/**
 * The options schema of the `web` driver: `browser`, then every option of the Chromium driver,
 * then those only the Firefox driver has (Chromium's declaration where both declare a key).
 * Built from their schemas, so an option added to either driver is accepted here too.
 */
export const WEB_OPTIONS: Schema = {
  browser: { type: { enum: BROWSERS }, example: "browser: 'firefox'" },
  ...chromiumOptions,
  ...Object.fromEntries(
    Object.entries(firefoxOptions).filter(([key]) => !(key in chromiumOptions)),
  ),
};

function refuseForeign(
  browser: WebBrowser,
  options: Readonly<Record<string, unknown>>,
  foreign: readonly string[],
  owner: WebBrowser,
): void {
  const given = foreign.filter((key) => options[key] !== undefined);
  if (given.length === 0) return;
  const names = given.join(', ');
  throw new PrismError({
    code: 'invalid-request',
    message: `${names} ${given.length === 1 ? 'is an option' : 'are options'} of the ${owner} driver, but this session launches ${browser}${browser === 'chromium' ? ' (the default)' : ''}. Remove ${given.length === 1 ? 'it' : 'them'}, or set browser: '${owner}'.`,
    retryable: false,
    details: { param: given[0], browser },
  });
}

/**
 * Creates the `web` driver: launches Chromium (default) or Firefox, as `browser` says, with the
 * same session API. `browser: 'chromium'` is {@link chromium}; `browser: 'firefox'` is
 * {@link firefox}.
 *
 * @returns A `Driver` for platform `web`.
 *
 * @example
 * ```ts
 * import { createWebDriver } from '@prismtest/web';
 *
 * const web = createWebDriver();
 * const session = await web.launch({ browser: 'firefox', headless: true });
 * await session.navigate?.('https://example.com');
 * await session.close();
 * ```
 */
export function createWebDriver(): Driver<WebLaunchOptions> {
  const chromiumOnly = onlyIn(chromiumOptions, firefoxOptions);
  const firefoxOnly = onlyIn(firefoxOptions, chromiumOptions);
  return {
    name: '@prismtest/web',
    platforms: ['web'],
    options: WEB_OPTIONS,
    launch: (options?: DriverLaunchOptions & WebLaunchOptions): Promise<DriverSession> => {
      const { browser = 'chromium', ...rest } = options ?? {};
      if (!BROWSERS.includes(browser)) {
        return Promise.reject(
          new PrismError({
            code: 'invalid-request',
            message: `browser must be one of ${BROWSERS.map((b) => `'${b}'`).join(', ')}, but got ${JSON.stringify(browser)}.`,
            retryable: false,
            details: { param: 'browser' },
          }),
        );
      }
      try {
        if (browser === 'firefox') {
          refuseForeign(browser, rest, chromiumOnly, 'chromium');
          return firefox.launch(rest);
        }
        refuseForeign(browser, rest, firefoxOnly, 'firefox');
        return chromium.launch(rest);
      } catch (err) {
        return Promise.reject(err as Error);
      }
    },
  };
}

/**
 * The `web` driver: Chromium by default, Firefox with `browser: 'firefox'`. This is what the
 * `web` platform launches. See {@link createWebDriver}.
 *
 * @example
 * ```ts
 * import { web } from '@prismtest/web';
 *
 * const session = await web.launch({ browser: 'firefox', headless: true });
 * console.log(session.info.device.browser?.name); // 'firefox'
 * await session.close();
 * ```
 */
export const web: Driver<WebLaunchOptions> = createWebDriver();
