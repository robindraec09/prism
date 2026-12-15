import type { DriverLaunchOptions } from '../driver/driver.js';
import { PrismError } from '../driver/errors.js';
import { isSecretParamName, maskUrl } from '../mask-url.js';
import { globalSecrets } from '../secrets.js';
import { checkTimeout } from '../wait/config.js';
import { APP_KEYS, appKeyNearMiss } from './schema.js';

/** URL schemes `baseUrl` may use: the ones a browser page can be opened from. */
const BASE_URL_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'file:']);

/**
 * Options of a driver that core does not know, for example `executablePath`
 * or `viewport` of the Chromium driver. They are passed to the driver as they
 * are, after `launch()` checked them against the driver's options schema
 * when it declares one (`Driver.options`, launch.md §9).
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
   * Web: base for relative URLs in `app.navigate('/login')`. An absolute
   * `http:`, `https:` or `file:` URL. It does not open a page by itself. A
   * user name and password in it are registered as secrets, so reports mask
   * them.
   */
  readonly baseUrl?: string;
  /**
   * Options of the `api` fixture from `@prismtest/api` (`baseUrl`, `headers`,
   * `timeoutMs`, …; see docs/design/api-testing.md). Core only checks that
   * it is an object; `@prismtest/api` checks the rest. Never passed to the
   * driver. Config only (`use.api`): `launch({ api })` is an
   * `invalid-request` error, because launch() does not read it.
   */
  readonly api?: Readonly<Record<string, unknown>>;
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

/** Plain data only: what can be sent to the worker processes. */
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
  // Before the values: `{ ID: 'x' }` is a typo of id, not a missing id. Only
  // near misses: other keys may belong to the driver (launch.md §9.1), which
  // checks them against its schema in launch(), or itself without one.
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    const guess = appKeyNearMiss(key);
    if (guess === undefined) continue;
    throw invalid(
      `${param}.${key}`,
      `${param}.${key} is not a key of app. Did you mean "${guess}"? Keys of app: ${APP_KEYS.join(', ')}, and the ones the driver adds. For example: ${param}: { id: 'com.example.shop', activity: '.MainActivity' }.`,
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
 * `maskUrl`, plus a user name and password written without a scheme
 * (`ada:s3cret@localhost:3000`), which `maskUrl` does not see as userinfo.
 * For messages about a `baseUrl`. Internal.
 */
export function maskBaseUrl(value: string): string {
  const masked = maskUrl(value);
  if (masked.includes('//')) return masked;
  const at = masked.lastIndexOf('@');
  return at < 0 ? masked : `***${masked.slice(at)}`;
}

/**
 * An absolute http:, https: or file: URL. `localhost:3000` parses as a URL
 * with the scheme `localhost:`, so parsing alone is not enough.
 */
function checkBaseUrl(value: string, param: string): void {
  const protocol = URL.canParse(value) ? new URL(value).protocol : undefined;
  if (protocol !== undefined && BASE_URL_PROTOCOLS.has(protocol)) return;
  const masked = maskBaseUrl(value);
  // A host without a scheme: `localhost:3000`, `shop.test/app`, `user:pw@host`.
  const hostLike =
    !value.includes('//') && (/^[\w.-]+(:\d+)?(\/|$)/.test(value) || value.includes('@'));
  const hint = hostLike ? ` If it is a host, add the scheme: 'http://${masked}'.` : '';
  throw invalid(
    param,
    `${param} must be an absolute http:, https: or file: URL, but got ${JSON.stringify(masked)}${protocol === undefined ? '' : ` (scheme "${protocol}")`}.${hint} For example: baseUrl: 'http://localhost:3000'.`,
  );
}

/**
 * Checks launch options (from a `launch()` call, or the config's `use` when
 * `inConfig` is true) and throws a `PrismError` `invalid-request` that names
 * the option, what it got and an example. Driver-specific options are not
 * checked here, except that config values must be plain data: their names
 * and types are checked against the driver's schema once the driver is known
 * (`checkDriverOptions`, called by `launch()` and `runTests`).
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
        checkBaseUrl(v as string, param);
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
      case 'api':
        // The api fixture's options (@prismtest/api checks them); never sent to a driver.
        if (!inConfig) {
          // launch() has no use for them; silently dropping them would hide a mistake.
          throw invalid(
            param,
            `${param} configures the api fixture and is only read from prism.config.ts (use: { api: { … } }); launch() does not use it. ` +
              "For a client with other options, call createApiClient() or createHttpClient() from 'prismtest/api'.",
          );
        }
        if (!isPlainObject(v)) {
          throw invalid(
            param,
            `${param} must be an object, but got ${describe(v)}. For example: api: { baseUrl: 'http://localhost:3000/api' }.`,
          );
        }
        checkPlainData(v, param);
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
  registerLaunchSecrets(config);
  const previous = defaults;
  defaults = { ...config };
  return previous;
}

/**
 * The secrets in launch options, for the secret registry: the user name and
 * password of `baseUrl`, and the values of `app.env` whose name looks secret
 * by the rule `maskUrl` applies to query parameters (`API_TOKEN`,
 * `DB_PASSWORD`, `SESSION_KEY`, …). Other `app.env` values are not secrets
 * (they would mask ordinary words such as `true` in every report); register
 * those with `registerSecret` or the config's `secrets`. Internal.
 */
export function launchSecrets(options: LaunchConfig): string[] {
  const out: string[] = [];
  const { baseUrl, app } = options;
  if (typeof baseUrl === 'string' && URL.canParse(baseUrl)) {
    const { username, password } = new URL(baseUrl);
    for (const part of [username, password]) {
      if (part === '') continue;
      out.push(part);
      try {
        const decoded = decodeURIComponent(part);
        if (decoded !== part) out.push(decoded);
      } catch {
        // Not valid percent-encoding: the raw part is what appears in text.
      }
    }
  }
  const env = (app as { env?: unknown } | undefined)?.env;
  if (isPlainObject(env)) {
    for (const [name, value] of Object.entries(env)) {
      if (typeof value === 'string' && isSecretParamName(name)) out.push(value);
    }
  }
  return out;
}

/** Adds {@link launchSecrets} to this process's secret registry. Internal. */
export function registerLaunchSecrets(options: LaunchConfig): void {
  const registry = globalSecrets();
  for (const secret of launchSecrets(options)) registry.add(secret);
}

/**
 * Call options over defaults, key by key (shallow: an `app` in the call
 * replaces the config's whole `app`), ignoring `undefined` in the call. With
 * `keepDefaults` false (the call names a platform whose driver differs from
 * the defaults' platform), the defaults are not used at all: their
 * driver-specific options would not fit. `launch()` decides that.
 */
export function mergeLaunchOptions(
  base: LaunchConfig,
  call: LaunchOptions & DriverSpecificOptions,
  keepDefaults = true,
): LaunchOptions & DriverSpecificOptions {
  const own = Object.fromEntries(Object.entries(call).filter(([, v]) => v !== undefined));
  return keepDefaults ? { ...base, ...own } : own;
}
