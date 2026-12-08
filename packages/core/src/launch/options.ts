import type { DriverLaunchOptions } from '../driver/driver.js';
import { PrismError } from '../driver/errors.js';
import { checkTimeout } from '../wait/config.js';
import { sameDriver } from './registry.js';

/**
 * Options of a driver that core does not know, for example `executablePath`
 * or `viewport` of the Chromium driver. They are passed to the driver as they
 * are.
 *
 * @example
 * ```ts
 * import type { DriverSpecificOptions } from '@prismtest/core';
 *
 * const chromiumOnly: DriverSpecificOptions = { viewport: { width: 390, height: 844 } };
 * ```
 */
export type DriverSpecificOptions = Readonly<Record<string, unknown>>;

/**
 * Options of {@link launch}: which platform, plus the platform-neutral
 * {@link DriverLaunchOptions} (`app`, `device`, `headless`, `timeoutMs`,
 * `signal`). Driver-specific options (for example `executablePath` for
 * Chromium) can be added next to them and are passed to the driver.
 *
 * @example
 * ```ts
 * import type { LaunchOptions } from '@prismtest/core';
 *
 * const web: LaunchOptions = { platform: 'web', headless: true, baseUrl: 'http://localhost:3000' };
 * const shop: LaunchOptions = { platform: 'android', device: 'emulator-5554', app: { id: 'com.example.shop' } };
 * ```
 */
export interface LaunchOptions extends DriverLaunchOptions {
  /**
   * Registered driver name: `web` (Chromium for now), `chromium` or `android`,
   * or a name a plugin registered with `registerDriver`. Required, here or in
   * the config's `use`.
   */
  readonly platform?: string;
  /**
   * Web: base for relative URLs in `app.navigate('/login')`. An absolute URL.
   * It does not open a page by itself.
   */
  readonly baseUrl?: string;
  /**
   * Cancels the launch, and is the default `signal` of every action the app
   * runs (the `app` fixture passes the test's `testInfo.signal`). Not allowed
   * in the config.
   */
  readonly signal?: AbortSignal;
}

/**
 * The `use` section of `prism.config.ts`: launch defaults for the `app`
 * fixture and every `launch()` call. Like {@link LaunchOptions} without
 * `signal`, and every value must be plain data (strings, numbers, booleans,
 * `null`, arrays and plain objects), because it is sent to the worker
 * processes.
 *
 * @example
 * ```ts
 * import type { LaunchConfig } from '@prismtest/core';
 *
 * const use: LaunchConfig = { platform: 'web', headless: true, viewport: { width: 1280, height: 720 } };
 * ```
 */
export type LaunchConfig = Omit<LaunchOptions, 'signal'> & DriverSpecificOptions;

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'function') return 'a function';
  if (value === null || typeof value !== 'object') return String(value);
  return Array.isArray(value) ? 'an array' : 'an object';
}

function invalid(param: string, message: string): PrismError {
  return new PrismError({ code: 'invalid-request', message, retryable: false, details: { param } });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function expectString(value: unknown, param: string, example: string): void {
  if (typeof value !== 'string' || value === '') {
    throw invalid(
      param,
      `${param} must be a non-empty string, but got ${describe(value)}. For example: ${example}.`,
    );
  }
}

/** Plain data only: what can be sent to a worker and written to a report. */
function checkPlainData(value: unknown, param: string): void {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item: unknown, i) => checkPlainData(item, `${param}[${i}]`));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) checkPlainData(item, `${param}.${key}`);
    return;
  }
  throw invalid(
    param,
    `${param} must be plain data (a string, number, boolean, null, array or plain object), because the config is sent to the worker processes, but got ${describe(value)}. Pass options that need code to launch() in a fixture instead.`,
  );
}

function checkApp(value: unknown, param: string): void {
  const example = `${param}: { id: 'com.example.shop' }`;
  if (!isPlainObject(value)) {
    throw invalid(
      param,
      `${param} must be an object, but got ${describe(value)}. For example: ${example}.`,
    );
  }
  expectString(value['id'], `${param}.id`, example);
  if (value['activity'] !== undefined) {
    expectString(
      value['activity'],
      `${param}.activity`,
      `${param}: { id, activity: '.MainActivity' }`,
    );
  }
  const args = value['args'];
  if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
    throw invalid(
      `${param}.args`,
      `${param}.args must be an array of strings, but got ${describe(args)}. For example: args: ['--demo'].`,
    );
  }
  const env = value['env'];
  if (
    env !== undefined &&
    (!isPlainObject(env) || Object.values(env).some((v) => typeof v !== 'string'))
  ) {
    throw invalid(
      `${param}.env`,
      `${param}.env must be an object of strings, but got ${describe(env)}. For example: env: { API_URL: 'http://10.0.2.2:3000' }.`,
    );
  }
}

/**
 * Checks launch options (from a `launch()` call, or the config's `use` when
 * `inConfig` is true) and throws a `PrismError` `invalid-request` that names
 * the option, what it got and an example. Driver-specific options are not
 * checked here, except that config values must be plain data.
 *
 * @param value - The options.
 * @param name - How errors name them, for example `use` or `launch() options`.
 * @param inConfig - `true` for the config: `signal` is not allowed and every value must be plain data.
 * @returns `value`, typed.
 * @throws PrismError `invalid-request`.
 *
 * @example
 * ```ts
 * import { checkLaunchOptions } from '@prismtest/core';
 *
 * checkLaunchOptions({ platform: 'web', headless: 'yes' }, 'use', true);
 * // PrismError: use.headless must be true or false, but got "yes". For example: headless: true.
 * ```
 */
export function checkLaunchOptions(value: unknown, name: string, inConfig = false): LaunchOptions {
  if (!isPlainObject(value)) {
    throw invalid(
      name,
      `${name} must be an object, but got ${describe(value)}. For example: { platform: 'web', headless: true }.`,
    );
  }
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    const param = `${name}.${key}`;
    switch (key) {
      case 'platform':
        expectString(v, param, "platform: 'web'");
        break;
      case 'baseUrl':
        expectString(v, param, "baseUrl: 'http://localhost:3000'");
        if (!URL.canParse(v as string)) {
          throw invalid(
            param,
            `${param} must be an absolute URL, but got ${describe(v)}. For example: baseUrl: 'http://localhost:3000'.`,
          );
        }
        break;
      case 'device':
        expectString(v, param, "device: 'emulator-5554'");
        break;
      case 'headless':
        if (typeof v !== 'boolean') {
          throw invalid(
            param,
            `${param} must be true or false, but got ${describe(v)}. For example: headless: true.`,
          );
        }
        break;
      case 'timeoutMs':
        checkTimeout(v, param);
        break;
      case 'app':
        checkApp(v, param);
        break;
      case 'signal':
        if (inConfig) {
          throw invalid(
            param,
            `${param} cannot be set in the config. Pass a signal to launch() instead; the app fixture passes the test's own.`,
          );
        }
        if (!(v instanceof AbortSignal)) {
          throw invalid(param, `${param} must be an AbortSignal, but got ${describe(v)}.`);
        }
        break;
      default:
        if (inConfig) checkPlainData(v, param);
    }
  }
  return value as LaunchOptions;
}

let defaults: LaunchConfig = {};

/**
 * The launch defaults `launch()` merges under its options: the config's `use`
 * in a test worker, else `{}`.
 *
 * @example
 * ```ts
 * import { getLaunchDefaults } from '@prismtest/core';
 *
 * getLaunchDefaults().platform; // 'web' with use: { platform: 'web' } in prism.config.ts
 * ```
 */
export function getLaunchDefaults(): LaunchConfig {
  return defaults;
}

/**
 * Replaces the launch defaults of this process. The runner calls it in each
 * worker with the config's `use`; call it yourself only when you use
 * `launch()` outside the runner. Checked like the config.
 *
 * @param config - The new defaults; `{}` clears them.
 * @returns The previous defaults, to restore them later.
 * @throws PrismError `invalid-request` for invalid options.
 *
 * @example
 * ```ts
 * import { launch, setLaunchDefaults } from '@prismtest/core';
 *
 * const previous = setLaunchDefaults({ platform: 'web', headless: true });
 * const app = await launch(); // a headless browser
 * await app.close();
 * setLaunchDefaults(previous);
 * ```
 */
export function setLaunchDefaults(config: LaunchConfig): LaunchConfig {
  checkLaunchOptions(config, 'launch defaults', true);
  const previous = defaults;
  defaults = { ...config };
  return previous;
}

/**
 * Call options over defaults, key by key (shallow: an `app` in the call
 * replaces the config's whole `app`). When the call names a platform with a
 * different driver than the defaults' platform, the defaults are not used at
 * all: their driver-specific options would not fit.
 */
export function mergeLaunchOptions(
  base: LaunchConfig,
  call: LaunchOptions & DriverSpecificOptions,
): LaunchOptions & DriverSpecificOptions {
  const own = Object.fromEntries(Object.entries(call).filter(([, v]) => v !== undefined));
  if (
    call.platform !== undefined &&
    base.platform !== undefined &&
    !sameDriver(call.platform, base.platform)
  ) {
    return own;
  }
  return { ...base, ...own };
}
