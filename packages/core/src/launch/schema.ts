/**
 * Driver option schemas (P0-28, launch.md §9): a driver declares the launch
 * options it accepts, so `launch()` and the config's `use` reject a typo
 * (`headles`) with a "did you mean" instead of passing it on to be ignored.
 * Dependency-free on purpose: a schema is plain data, checked by core.
 */
import type { Driver } from '../driver/driver.js';
import { PrismError } from '../driver/errors.js';
import { levenshtein } from '../wait/nearest.js';

/**
 * The type of one driver option:
 *
 * - `'string'`, `'number'` (finite), `'integer'`, `'boolean'`;
 * - `'string[]'`: an array of strings;
 * - `'string-record'`: an object whose values are strings (environment variables, headers);
 * - `'any'`: anything (config values must still be plain data);
 * - `{ enum: [...] }`: one of the listed strings, numbers or booleans;
 * - `{ object: schema }`: an object whose keys are checked by a nested schema.
 *
 * @example
 * ```ts
 * import type { DriverOptionType } from '@prismtest/core';
 *
 * const colorScheme: DriverOptionType = { enum: ['light', 'dark'] };
 * const viewport: DriverOptionType = { object: { width: 'integer', height: 'integer' } };
 * ```
 */
export type DriverOptionType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'string[]'
  | 'string-record'
  | 'any'
  | { readonly enum: readonly (string | number | boolean)[] }
  | { readonly object: DriverOptionsSchema };

/**
 * A driver option with more than its type: whether `null` is allowed, whether
 * it is required (inside an `object` type; a top-level option is always
 * optional), and an example shown in errors.
 *
 * @example
 * ```ts
 * import type { DriverOptionSpec } from '@prismtest/core';
 *
 * const viewport: DriverOptionSpec = {
 *   type: { object: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } } },
 *   nullable: true,
 *   example: 'viewport: { width: 1280, height: 720 }',
 * };
 * ```
 */
export interface DriverOptionSpec {
  readonly type: DriverOptionType;
  /** `null` is a valid value. Default `false`. */
  readonly nullable?: boolean;
  /** Inside an `object` type: the key must be present. Ignored at the top level. */
  readonly required?: boolean;
  /** Shown after "For example:" in errors, such as `executablePath: '/usr/bin/chromium'`. */
  readonly example?: string;
}

/**
 * The launch options a driver accepts besides the shared ones
 * ({@link SHARED_LAUNCH_OPTIONS}: `platform`, `baseUrl`, `app`, `device`,
 * `headless`, `timeoutMs`, `signal`, `api`), which core checks for every
 * driver and which a schema must not declare. Set it as `Driver.options`.
 * A driver without a schema accepts any key, as before P0-28. Core freezes
 * a schema (deeply) the first time it checks it, so it cannot be changed
 * after that; build a new schema instead of editing one.
 *
 * @example
 * ```ts
 * import type { Driver, DriverOptionsSchema } from '@prismtest/core';
 *
 * const options: DriverOptionsSchema = {
 *   executablePath: { type: 'string', example: "executablePath: '/usr/bin/firefox'" },
 *   args: 'string[]',
 *   colorScheme: { enum: ['light', 'dark'] },
 * };
 * declare const launchFirefox: Driver['launch'];
 * const firefox: Driver = { name: '@acme/prism-firefox', platforms: ['web'], options, launch: launchFirefox };
 * ```
 */
export type DriverOptionsSchema = Readonly<Record<string, DriverOptionType | DriverOptionSpec>>;

/**
 * Launch options every driver gets, checked by core (`checkLaunchOptions`)
 * rather than by a driver's schema. `signal` is `launch()` only and `api` is
 * config only, but both are core's.
 *
 * @example
 * ```ts
 * import { SHARED_LAUNCH_OPTIONS } from '@prismtest/core';
 *
 * SHARED_LAUNCH_OPTIONS.includes('headless'); // true
 * ```
 */
export const SHARED_LAUNCH_OPTIONS: readonly string[] = Object.freeze([
  'api',
  'app',
  'baseUrl',
  'device',
  'headless',
  'platform',
  'signal',
  'timeoutMs',
]);

const SHARED: ReadonlySet<string> = new Set(SHARED_LAUNCH_OPTIONS);

/** The fields of a {@link DriverOptionSpec}. */
const SPEC_KEYS: ReadonlySet<string> = new Set(['type', 'nullable', 'required', 'example']);

const SIMPLE: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'string[]',
  'string-record',
  'any',
]);

/** How many leading letters `a` and `b` share (both lower case). */
function commonPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * The closest of `known` to `input`, compared without case: a typo (edit
 * distance <= `maxDistance`) or, with `prefix`, the same first four letters.
 * Ties go to the longest common prefix (`appId` suggests `app`, not `api`).
 * `undefined` when none is close, or the closest is `input` itself. Internal;
 * the registry suggests platform names with it too.
 */
export function closestName(
  input: string,
  known: Iterable<string>,
  {
    maxDistance = 2,
    prefix = true,
  }: { maxDistance?: number | ((a: string, b: string) => number); prefix?: boolean } = {},
): string | undefined {
  const lower = input.toLowerCase();
  let best: { name: string; distance: number; shared: number } | undefined;
  for (const name of known) {
    const other = name.toLowerCase();
    const distance = levenshtein(lower, other);
    const limit = typeof maxDistance === 'number' ? maxDistance : maxDistance(lower, other);
    const close =
      distance <= limit || (prefix && lower.length >= 4 && other.startsWith(lower.slice(0, 4)));
    if (!close) continue;
    const shared = commonPrefix(lower, other);
    if (
      best === undefined ||
      distance < best.distance ||
      (distance === best.distance && shared > best.shared)
    ) {
      best = { name, distance, shared };
    }
  }
  return best === undefined || best.name === input ? undefined : best.name;
}

/**
 * The shared options a lenient check compares keys with (launch.md §9.3):
 * the ones long enough that a near miss is a typo. `api`, `app`, `device`
 * and `signal` are left out: other drivers' `apk`, `apps`, `deviceId` are
 * near them without being typos of them.
 */
const LENIENT_SHARED: readonly string[] = ['baseUrl', 'headless', 'platform', 'timeoutMs'];

/**
 * The typo threshold of lenient mode (launch.md §9.3): one edit when the
 * longer name has up to 6 letters, two when it is longer. Case never counts.
 */
function lenientDistance(a: string, b: string): number {
  return Math.max(a.length, b.length) <= 6 ? 1 : 2;
}

/** Leaves a trace of a key lenient mode left out, under `PRISM_DEBUG=1` only. */
function traceDropped(param: string, driver: string): void {
  if (process.env['PRISM_DEBUG'] !== '1') return;
  process.stderr.write(
    `prism: ${param} is left out of this launch: ${driver} does not declare it, and launch defaults without a platform may hold options of other drivers (launch.md §9.3).\n`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function spec(entry: DriverOptionType | DriverOptionSpec): DriverOptionSpec {
  return typeof entry === 'object' && 'type' in entry ? entry : { type: entry };
}

/**
 * Schemas already checked, so a driver's schema is walked once per process.
 * They are frozen when added, so a schema changed after its first check
 * cannot skip the check.
 */
const checkedSchemas = new WeakSet<object>();

/** Freezes `value` and every object and array in it. */
function deepFreeze(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const item of Object.values(value)) deepFreeze(item);
}

/**
 * Checks the shape of a driver's schema and throws `invalid-request` naming
 * the driver and the bad entry. Called by `registerDriver` for driver objects
 * and before the first use of a driver loaded from a package. A valid schema
 * is then frozen, deeply: it is checked once, so it must not change. Internal.
 */
export function checkDriverSchema(driver: Pick<Driver<never>, 'name' | 'options'>): void {
  const schema = driver.options;
  if (schema === undefined || checkedSchemas.has(schema)) return;
  const fail: (where: string, problem: string) => never = (where, problem) => {
    throw new PrismError({
      code: 'invalid-request',
      message: `The driver ${driver.name} declares invalid launch options: ${where} ${problem}. Fix the driver's options schema (see DriverOptionsSchema), or remove it to accept any option.`,
      retryable: false,
      details: { param: 'options', driver: driver.name },
    });
  };
  const walk = (s: unknown, path: string, top: boolean): void => {
    if (!isPlainObject(s)) fail(path || 'options', 'must be an object of option types');
    for (const [key, entry] of Object.entries(s)) {
      const where = path === '' ? `"${key}"` : `"${path}.${key}"`;
      if (top && SHARED.has(key)) {
        fail(
          where,
          `is a shared option that core checks for every driver (${SHARED_LAUNCH_OPTIONS.join(', ')}), so it must not be declared`,
        );
      }
      let type: unknown = entry;
      if (isPlainObject(entry) && 'type' in entry) {
        for (const field of Object.keys(entry)) {
          if (!SPEC_KEYS.has(field)) {
            fail(
              where,
              `has an unknown key ${JSON.stringify(field)}; a spec takes only type, nullable, required and example`,
            );
          }
        }
        for (const flag of ['nullable', 'required'] as const) {
          if (entry[flag] !== undefined && typeof entry[flag] !== 'boolean') {
            fail(where, `must have ${flag}: true or false`);
          }
        }
        if (entry['example'] !== undefined && typeof entry['example'] !== 'string') {
          fail(where, 'must have an example that is a string');
        }
        type = entry['type'];
      }
      const dotted = path === '' ? key : `${path}.${key}`;
      if (typeof type === 'string') {
        if (!SIMPLE.has(type)) fail(where, `has an unknown type ${JSON.stringify(type)}`);
      } else if (isPlainObject(type) && ('enum' in type || 'object' in type)) {
        if (Object.keys(type).length !== 1) {
          fail(where, 'must be either { enum: [...] } or { object: {...} }, with no other keys');
        }
        if ('enum' in type) {
          const values = type['enum'];
          if (
            !Array.isArray(values) ||
            values.length === 0 ||
            values.some((v) => !['string', 'number', 'boolean'].includes(typeof v))
          ) {
            fail(where, 'must list at least one string, number or boolean in enum');
          }
        } else {
          walk(type['object'], dotted, false);
        }
      } else {
        fail(where, 'must be a type name, { enum: [...] }, { object: {...} } or { type, ... }');
      }
    }
  };
  walk(schema, '', true);
  deepFreeze(schema);
  checkedSchemas.add(schema);
}

/** The kind of a value, never the value itself: options may hold secrets. */
function kind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  switch (typeof value) {
    case 'string':
      return 'a string';
    case 'number':
      if (!Number.isFinite(value)) return 'a number that is not finite';
      return Number.isInteger(value) ? 'a whole number' : 'a number';
    case 'boolean':
      return 'a boolean';
    case 'function':
      return 'a function';
    case 'object':
      return 'an object';
    default:
      return typeof value;
  }
}

function expected(type: DriverOptionType): string {
  if (typeof type === 'string') {
    return {
      string: 'a string',
      number: 'a finite number',
      integer: 'a whole number',
      boolean: 'true or false',
      'string[]': 'an array of strings',
      'string-record': 'an object of strings',
      any: 'any value',
    }[type];
  }
  if ('enum' in type) return `one of ${type.enum.map((v) => JSON.stringify(v)).join(', ')}`;
  return 'an object';
}

function example(key: string, s: DriverOptionSpec): string {
  if (s.example !== undefined) return ` For example: ${s.example}.`;
  const type = s.type;
  if (typeof type === 'object' && 'enum' in type) {
    return ` For example: ${key}: ${JSON.stringify(type.enum[0])}.`;
  }
  const simple: Partial<Record<string, string>> = {
    boolean: 'true',
    'string[]': "['…']",
    'string-record': "{ NAME: 'value' }",
  };
  const sample = typeof type === 'string' ? simple[type] : undefined;
  return sample === undefined ? '' : ` For example: ${key}: ${sample}.`;
}

function matches(value: unknown, type: DriverOptionType): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'string[]':
      return Array.isArray(value) && value.every((v) => typeof v === 'string');
    case 'string-record':
      return isPlainObject(value) && Object.values(value).every((v) => typeof v === 'string');
    case 'any':
      return true;
    default:
      return 'enum' in type ? type.enum.includes(value as never) : isPlainObject(value);
  }
}

function invalid(param: string, message: string, extra: Record<string, unknown> = {}): PrismError {
  return new PrismError({
    code: 'invalid-request',
    message,
    retryable: false,
    details: { param, ...extra },
  });
}

/** Checks one value against its spec, nested objects included. */
function checkValue(
  value: unknown,
  entry: DriverOptionSpec,
  key: string,
  param: string,
  parentHint = '',
): void {
  if (value === null && entry.nullable === true) return;
  // A nested key without its own example shows the top-level option's.
  const hint = entry.example === undefined && parentHint !== '' ? parentHint : example(key, entry);
  if (entry.type === 'string-record' && isPlainObject(value)) {
    // Name the key (keys are safe to show, §9.2), never the value.
    const bad = Object.entries(value).find(([, v]) => typeof v !== 'string');
    if (bad !== undefined) {
      const at = `${param}.${bad[0]}`;
      throw invalid(at, `${at} must be a string, but got ${kind(bad[1])}.${hint}`);
    }
  }
  if (!matches(value, entry.type)) {
    const nullable = entry.nullable === true ? ' or null' : '';
    const got =
      entry.type === 'string[]' && Array.isArray(value)
        ? 'an array with an item that is not a string'
        : kind(value);
    throw invalid(
      param,
      `${param} must be ${expected(entry.type)}${nullable}, but got ${got}.${hint}`,
    );
  }
  const type = entry.type;
  if (typeof type !== 'object' || !('object' in type)) return;
  const object = value as Record<string, unknown>;
  const nested = type.object;
  for (const [name, item] of Object.entries(object)) {
    if (item === undefined) continue;
    const child = nested[name];
    if (child === undefined || !Object.hasOwn(nested, name)) {
      const guess = closestName(name, Object.keys(nested));
      throw invalid(
        `${param}.${name}`,
        `${param}.${name} is not a known key of ${key}.${guess === undefined ? '' : ` Did you mean "${guess}"?`} Its keys: ${Object.keys(nested).join(', ')}.${hint}`,
      );
    }
    checkValue(item, spec(child), name, `${param}.${name}`, hint);
  }
  for (const [name, child] of Object.entries(nested)) {
    if (spec(child).required === true && object[name] === undefined) {
      throw invalid(`${param}.${name}`, `${param}.${name} is required.${hint}`);
    }
  }
}

/**
 * How {@link checkDriverOptions} names the options in its errors.
 *
 * @example
 * ```ts
 * import { checkDriverOptions, type CheckDriverOptionsSettings } from '@prismtest/core';
 * import { chromium } from '@prismtest/web';
 *
 * const settings: CheckDriverOptionsSettings = { name: 'launch() options', platform: 'web', context: 'launch' };
 * checkDriverOptions({ headles: true }, chromium, settings);
 * // PrismError: launch() options.headles is not an option of platform "web" (@prismtest/web). Did you mean "headless"? …
 * ```
 */
export interface CheckDriverOptionsSettings {
  /** How errors name the options, for example `launch() options` or `use`. Default `options`. */
  readonly name?: string;
  /** The platform name the driver was resolved from, for messages. */
  readonly platform?: string;
  /**
   * Where the options come from, which decides the shared options errors
   * list and suggest: `'config'` (`use`, no `signal`) or `'launch'`
   * (`launch()` options, no `api`). Default: all of them.
   */
  readonly context?: 'config' | 'launch';
  /** Appended to errors, to say where the options came from. */
  readonly source?: string;
}

/**
 * The runner's settings on top of {@link CheckDriverOptionsSettings}, for
 * launch defaults (launch.md §9.3, §9.4). Not exported from the package.
 */
export interface DriverOptionsCheck extends CheckDriverOptionsSettings {
  /**
   * For launch defaults that name no platform, which may hold options of
   * other drivers: a key this driver does not declare is left out instead of
   * rejected, unless it looks like a typo of one of its options or of
   * `baseUrl`, `headless`, `platform` or `timeoutMs`: same letters but for
   * case, or one edit away (two for names longer than 6 letters). A key in
   * `declaredElsewhere` is never a typo. Left-out keys are traced to stderr
   * under `PRISM_DEBUG=1` (launch.md §9.3). Default `false`.
   */
  readonly lenient?: boolean;
  /**
   * In lenient mode, option names other drivers declare (the ones this
   * process has loaded): such a key is left out, never taken for a typo.
   */
  readonly declaredElsewhere?: Iterable<string>;
  /**
   * With `lenient`: keep the keys that are not typos, unchecked, instead of
   * leaving them out. For a check made before the driver that will run is
   * known for sure, such as the host check of `runTests` (a plugin in the
   * test files may register another driver for the platform): it rejects
   * only near misses and leaves the rest to `launch()` (launch.md §9.4).
   * Nothing is traced. Default `false`.
   */
  readonly keepUnknown?: boolean;
}

/** The shared options that are valid in `context`, for errors and suggestions. */
function sharedFor(context: 'config' | 'launch' | undefined): readonly string[] {
  if (context === 'config') return SHARED_LAUNCH_OPTIONS.filter((k) => k !== 'signal');
  if (context === 'launch') return SHARED_LAUNCH_OPTIONS.filter((k) => k !== 'api');
  return SHARED_LAUNCH_OPTIONS;
}

/**
 * Checks driver-specific launch options against the driver's schema
 * (`Driver.options`): every key must be a shared option
 * ({@link SHARED_LAUNCH_OPTIONS}, checked separately by `checkLaunchOptions`)
 * or one the driver declares, with a value of the declared type. An unknown
 * key is an `invalid-request` with the closest known name; a wrong type
 * names the expected type and an example. Values are never shown, since
 * options may hold secrets. A driver without a schema accepts every key.
 * `launch()` and `runTests` call it; drivers can call it when they are
 * launched directly.
 *
 * @param options - The launch options.
 * @param driver - The driver whose `options` schema applies.
 * @param settings - How to name the options in errors.
 * @returns `options` itself.
 * @throws PrismError `invalid-request` for an unknown key or a wrong type,
 *   or when the driver's schema itself is invalid.
 *
 * @example
 * ```ts
 * import { checkDriverOptions } from '@prismtest/core';
 * import { chromium } from '@prismtest/web';
 *
 * checkDriverOptions({ headless: true, viewport: { width: 390, height: 844 } }, chromium); // ok
 * checkDriverOptions({ executablepath: '/usr/bin/chromium' }, chromium, { name: 'use', platform: 'web' });
 * // PrismError: use.executablepath is not an option of platform "web" (@prismtest/web). Did you mean "executablePath"? …
 * ```
 */
export function checkDriverOptions<T extends object>(
  options: T,
  driver: Pick<Driver<never>, 'name' | 'options'>,
  settings: CheckDriverOptionsSettings = {},
): T {
  // Only the public settings: lenient mode is the runner's (DriverOptionsCheck).
  const { name, platform, context, source } = settings;
  return checkDriverOptionsWith(options, driver, { name, platform, context, source });
}

/**
 * {@link checkDriverOptions} with the runner's settings (lenient mode for
 * launch defaults, §9.3; the host check, §9.4). Returns `options` itself, or
 * in lenient mode without `keepUnknown` a copy without the keys this driver
 * does not declare when there were any. Internal.
 */
export function checkDriverOptionsWith<T extends object>(
  options: T,
  driver: Pick<Driver<never>, 'name' | 'options'>,
  settings: DriverOptionsCheck = {},
): T {
  const schema = driver.options;
  if (schema === undefined) return options;
  checkDriverSchema(driver);
  const { name = 'options', platform, lenient = false, source, context } = settings;
  const keepUnknown = lenient && settings.keepUnknown === true;
  const declared = Object.keys(schema);
  const shared = sharedFor(context);
  const known = [...declared, ...shared];
  const elsewhere = new Set(lenient ? (settings.declaredElsewhere ?? []) : []);
  const target = platform === undefined ? driver.name : `platform "${platform}" (${driver.name})`;
  const from = source === undefined ? '' : ` ${source}`;
  let dropped = false;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (SHARED.has(key) || value === undefined) {
      kept[key] = value;
      continue;
    }
    const param = `${name}.${key}`;
    if (!Object.hasOwn(schema, key)) {
      const guess = lenient
        ? elsewhere.has(key)
          ? undefined
          : closestName(key, [...declared, ...LENIENT_SHARED], {
              maxDistance: lenientDistance,
              prefix: false,
            })
        : closestName(key, known);
      if (keepUnknown && guess === undefined) {
        // Not a near miss: launch() checks it against the driver that runs.
        kept[key] = value;
        continue;
      }
      if (lenient && guess === undefined) {
        traceDropped(param, driver.name);
        dropped = true;
        continue;
      }
      // The did-you-mean says it is a typo; lenient mode adds why it is not left out.
      const why =
        lenient && !keepUnknown
          ? ' Launch defaults without a platform may hold options of other drivers, which this launch leaves out, but this key looks like a typo, so it is not left out. Fix it, or name the platform in the defaults.'
          : '';
      throw invalid(
        param,
        `${param} is not an option of ${target}.${guess === undefined ? '' : ` Did you mean "${guess}"?`} Options of ${driver.name}: ${declared.join(', ') || '(none)'}; options of every platform: ${[...shared].sort().join(', ')}.${why}${from}`,
        { option: key, driver: driver.name, ...(platform === undefined ? {} : { platform }) },
      );
    }
    const entry = schema[key];
    if (entry !== undefined) {
      try {
        checkValue(value, spec(entry), key, param);
      } catch (error) {
        if (from === '' || !(error instanceof PrismError)) throw error;
        throw new PrismError({
          code: error.code,
          message: `${error.message}${from}`,
          retryable: false,
          ...(error.details === undefined ? {} : { details: error.details }),
        });
      }
    }
    kept[key] = value;
  }
  return dropped ? (kept as T) : options;
}
