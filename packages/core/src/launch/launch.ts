import type { Driver, DriverSession } from '../driver/driver.js';
import { PrismError, isPrismError } from '../driver/errors.js';
import { createApp, type App } from './app.js';
import {
  checkLaunchOptions,
  getLaunchDefaults,
  mergeLaunchOptions,
  registerLaunchSecrets,
  type DriverSpecificOptions,
  type LaunchConfig,
  type LaunchOptions,
} from './options.js';
import { declaredOptionNames, registeredDrivers, resolveDriver } from './registry.js';
import { checkDriverOptions, checkDriverOptionsWith } from './schema.js';

/**
 * Starts a browser page, app or device session and returns it as an
 * {@link App} (CORE-1). The platform picks a registered driver (`web`,
 * `chromium`, `android`, or one a plugin added with `registerDriver`); its
 * package is imported on first use.
 *
 * Options are merged over the launch defaults, which in a test worker are the
 * `use` section of `prism.config.ts`: a key given here wins over the config's.
 * When the call names a platform whose driver differs from the driver of the
 * config's platform, the config's `use` is ignored (names that resolve to the
 * same driver, such as `web` and `chromium`, share it). A `use` without a
 * platform applies to every launch.
 *
 * Driver-specific keys (`executablePath`, `viewport`, …) are checked against
 * the driver's options schema when it declares one (`Driver.options`), before
 * the driver starts: an unknown key is an `invalid-request` with the closest
 * known name. A key from a `use` without a platform that this driver does not
 * declare is left out of this launch (it may be meant for another driver),
 * unless no known driver declares it and it looks like a typo of one of this
 * driver's options or of `baseUrl`, `headless`, `platform` or `timeoutMs`
 * (launch.md §9.3); `PRISM_DEBUG=1` traces what is left out. A driver without a schema gets
 * every key unchanged.
 *
 * The user name and password of `baseUrl`, and `app.env` values under
 * secret-looking names (`API_TOKEN`, …), are registered as secrets, so
 * reports mask them.
 *
 * In tests, prefer the `app` fixture, which launches from the config and
 * closes the app after the test. Call `launch()` for a second app in one test,
 * or outside the runner; then close the app yourself.
 *
 * @param options - Platform and driver options; see {@link LaunchOptions}.
 * @returns The app. Close it with `app.close()`.
 * @throws PrismError `invalid-request` for no platform, an unknown platform,
 *   an invalid option, or a key the driver's options schema does not know;
 *   `unsupported` when the driver package is missing; or whatever the driver rejects with (for example `app-not-running` when the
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
 *
 * // A typo fails before the browser starts:
 * await launch({ platform: 'web', headles: true });
 * // PrismError: launch() options.headles is not an option of platform "web" (@prismtest/web). Did you mean "headless"? …
 * ```
 */
export async function launch<TDriverOptions extends object = DriverSpecificOptions>(
  options: LaunchOptions & TDriverOptions = {} as LaunchOptions & TDriverOptions,
): Promise<App> {
  checkLaunchOptions(options, 'launch() options');
  const call = options as LaunchOptions & DriverSpecificOptions;
  const defaults = getLaunchDefaults();
  const platform = call.platform ?? defaults.platform;
  if (platform === undefined) {
    throw new PrismError({
      code: 'invalid-request',
      message: `launch() needs a platform, and none is set. Pass one, for example launch({ platform: 'web' }), or set it in prism.config.ts: use: { platform: 'web' }. Known platforms: ${registeredDrivers().join(', ')}.`,
      retryable: false,
      details: { param: 'platform' },
    });
  }
  const driver = await resolveDriver(platform);
  const keepDefaults =
    call.platform === undefined ||
    defaults.platform === undefined ||
    (await resolvesTo(defaults.platform, driver));
  // Driver option schemas (launch.md §9): checked once the driver is known, before it starts.
  checkDriverOptions(call, driver, { name: 'launch() options', platform, context: 'launch' });
  const base = keepDefaults
    ? checkDriverOptionsWith(defaults, driver, {
        name: 'use',
        platform,
        context: 'config',
        // Defaults without a platform may serve several drivers (§9.3).
        lenient: defaults.platform === undefined,
        declaredElsewhere: declaredOptionNames(),
        source: DEFAULTS_SOURCE,
      })
    : defaults;
  const merged = mergeLaunchOptions(base, call, keepDefaults);
  registerLaunchSecrets(merged);
  // `api` holds the api fixture's options (@prismtest/api), not the driver's.
  const { platform: _platform, baseUrl, api: _api, ...driverOptions } = merged;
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
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.details === undefined ? {} : { details: error.details }),
      cause: error,
    });
  }
  return createApp(session, {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(call.signal === undefined ? {} : { signal: call.signal }),
  });
}

/** Where launch defaults come from, for errors about them. */
const DEFAULTS_SOURCE =
  'It comes from the launch defaults: use in prism.config.ts, or setLaunchDefaults().';

/**
 * Checks the config's `use` against the options schema of the driver its
 * platform resolves to, for an early error before any worker starts
 * (launch.md §9.4). The host may not see the driver the workers launch: a
 * plugin registered only in test files can replace the platform's driver
 * with one that takes other options. So only near misses of a declared or
 * shared option (`headles`, the lenient typo rule of §9.3) and wrong types
 * of declared options are rejected here; other unknown keys are left to
 * `launch()` in the worker, which checks them strictly against the driver
 * registered there. Skipped when `use` names no platform, or when the
 * platform cannot be resolved in this process (`unsupported`: a package that
 * is not installed; or an unknown platform: a plugin registered only in test
 * files). Any other error, such as a driver whose options schema is invalid,
 * is thrown. Internal, for `runTests`.
 */
export async function checkLaunchConfig(use: LaunchConfig, name = 'use'): Promise<void> {
  if (use.platform === undefined) return;
  let driver: Driver<never>;
  try {
    driver = await resolveDriver(use.platform);
  } catch (error) {
    // Only "not resolvable here" is left to launch(); a broken driver (an invalid schema) fails now.
    if (isPrismError(error, 'unsupported')) return;
    if (isPrismError(error, 'invalid-request') && error.details?.['param'] === 'platform') return;
    throw error;
  }
  checkDriverOptionsWith(use, driver, {
    name,
    platform: use.platform,
    context: 'config',
    lenient: true,
    keepUnknown: true,
    declaredElsewhere: declaredOptionNames(),
    source: `This was checked before any worker started, against the driver registered for "${use.platform}" in the host process (${driver.name}), before any test file was loaded. If a plugin registers "${use.platform}" in test files only, register it in prism.config.ts too.`,
  });
}

/**
 * Whether `name` resolves to `driver`: `web` and `chromium` do, and so does a
 * name a plugin registered with the same driver object. A name whose driver
 * cannot be loaded does not.
 */
async function resolvesTo(name: string, driver: Driver<never>): Promise<boolean> {
  try {
    return (await resolveDriver(name)) === driver;
  } catch {
    return false;
  }
}
