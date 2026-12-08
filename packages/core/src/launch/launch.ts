import type { DriverSession } from '../driver/driver.js';
import { PrismError, isPrismError } from '../driver/errors.js';
import { createApp, type App } from './app.js';
import {
  checkLaunchOptions,
  getLaunchDefaults,
  mergeLaunchOptions,
  type DriverSpecificOptions,
  type LaunchOptions,
} from './options.js';
import { registeredDrivers, resolveDriver } from './registry.js';

/**
 * Starts a browser page, app or device session and returns it as an
 * {@link App} (CORE-1). The platform picks a registered driver (`web`,
 * `chromium`, `android`, or one a plugin added with `registerDriver`); its
 * package is imported on first use.
 *
 * Options are merged over the launch defaults, which in a test worker are the
 * `use` section of `prism.config.ts`: a key given here wins over the config's.
 * When the call names a platform with another driver than the config's, the
 * config's `use` is ignored. Keys core does not know (`executablePath`,
 * `viewport`, …) go to the driver unchanged.
 *
 * In tests, prefer the `app` fixture, which launches from the config and
 * closes the app after the test. Call `launch()` for a second app in one test,
 * or outside the runner; then close the app yourself.
 *
 * @param options - Platform and driver options; see {@link LaunchOptions}.
 * @returns The app. Close it with `app.close()`.
 * @throws PrismError `invalid-request` for no platform, an unknown platform or
 *   an invalid option; `unsupported` when the driver package is missing; or
 *   whatever the driver rejects with (for example `app-not-running` when the
 *   browser cannot start), with the platform added to the message.
 *
 * @example
 * ```ts
 * import { by, expect, launch } from 'prismtest';
 *
 * const app = await launch({ platform: 'web', headless: true });
 * try {
 *   await app.navigate('https://example.com');
 *   await expect(app.find(by.role('heading', { name: 'Example Domain' }))).toBeVisible();
 * } finally {
 *   await app.close();
 * }
 * ```
 */
export async function launch<TDriverOptions extends object = DriverSpecificOptions>(
  options: LaunchOptions & TDriverOptions = {} as LaunchOptions & TDriverOptions,
): Promise<App> {
  checkLaunchOptions(options, 'launch() options');
  const merged = mergeLaunchOptions(
    getLaunchDefaults(),
    options as LaunchOptions & DriverSpecificOptions,
  );
  const { platform, baseUrl, ...driverOptions } = merged;
  if (platform === undefined) {
    throw new PrismError({
      code: 'invalid-request',
      message: `launch() needs a platform, and none is set. Pass one, for example launch({ platform: 'web' }), or set it in prism.config.ts: use: { platform: 'web' }. Known platforms: ${registeredDrivers().join(', ')}.`,
      retryable: false,
      details: { param: 'platform' },
    });
  }
  const driver = await resolveDriver(platform);
  // The registry keeps drivers as Driver<never>: their own option types are not known here.
  const start = driver.launch as unknown as (o: object) => Promise<DriverSession>;
  let session: DriverSession;
  try {
    session = await start(driverOptions);
  } catch (error) {
    if (!isPrismError(error)) throw error;
    throw new PrismError({
      code: error.code,
      message: `Could not launch platform "${platform}" (${driver.name}): ${error.message}`,
      retryable: error.retryable,
      ...(error.details === undefined ? {} : { details: error.details }),
      cause: error,
    });
  }
  return createApp(session, {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}
