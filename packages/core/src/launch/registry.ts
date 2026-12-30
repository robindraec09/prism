/**
 * The driver registry (CORE-1, RUN-6): which {@link Driver} `launch()` uses
 * for a platform name such as `web` or `android`. Drivers live in their own
 * packages and are imported lazily, so core never imports a driver package
 * statically (launch.md §3).
 */
import type { Driver } from '../driver/driver.js';
import { PrismError } from '../driver/errors.js';
import { checkDriverSchema, closestName } from './schema.js';

/**
 * A driver that lives in a package and is imported on first use.
 *
 * `importModule` imports the package. It defaults to `import(packageName)`
 * from `@prismtest/core`'s own location, which finds the package only where
 * the package manager hoists it next to core (npm, Yarn classic). Packages
 * that depend on the driver package (such as `prismtest`) pass their own
 * `() => import('…')` so it resolves from their dependencies.
 *
 * @example
 * ```ts
 * import { registerDriver, type DriverPackage } from '@prismtest/core';
 *
 * const firefox: DriverPackage = {
 *   packageName: '@acme/prism-firefox',
 *   exportName: 'firefox',
 *   importModule: () => import('@acme/prism-firefox'),
 * };
 * registerDriver('firefox', firefox);
 * ```
 */
export interface DriverPackage {
  /** npm package name, for example `@prismtest/web`. Shown in errors with how to install it. */
  readonly packageName: string;
  /** Named export holding the `Driver`, for example `chromium`. */
  readonly exportName: string;
  /** Imports the package. Default: `import(packageName)` from `@prismtest/core`. */
  readonly importModule?: () => Promise<unknown>;
}

/**
 * What {@link registerDriver} accepts: a driver object, or a package to import
 * it from on first use.
 *
 * @example
 * ```ts
 * import type { DriverSource } from '@prismtest/core';
 *
 * const lazy: DriverSource = { packageName: '@prismtest/web', exportName: 'chromium' };
 * ```
 */
export type DriverSource = Driver<never> | DriverPackage;

interface Entry {
  readonly source: DriverSource;
  /** The loaded driver, or the load in progress. Cleared when loading fails. */
  loaded?: Promise<Driver<never>>;
  /** The driver once `loaded` settled, for {@link declaredOptionNames}. */
  driver?: Driver<never>;
}

const NAME = /^[a-z][a-z0-9-]*$/;

/** Core's own entries, which {@link replaceBuiltinDriver} may replace. */
const builtinEntries = new WeakSet<Entry>();

/**
 * Built-in names. `web` is `@prismtest/web`'s `web` driver: Chromium, or Firefox with
 * `browser: 'firefox'` (WEB-2); `chromium` and `firefox` name one browser each.
 */
function builtins(): Map<string, Entry> {
  const web: DriverPackage = { packageName: '@prismtest/web', exportName: 'web' };
  const chromium: DriverPackage = { packageName: '@prismtest/web', exportName: 'chromium' };
  const firefox: DriverPackage = { packageName: '@prismtest/web', exportName: 'firefox' };
  const android: DriverPackage = { packageName: '@prismtest/android', exportName: 'android' };
  const entries: [string, Entry][] = [
    ['web', { source: web }],
    ['chromium', { source: chromium }],
    ['firefox', { source: firefox }],
    ['android', { source: android }],
  ];
  for (const [, entry] of entries) builtinEntries.add(entry);
  return new Map(entries);
}

let registry = builtins();

function isDriver(value: unknown): value is Driver<never> {
  const d = value as Partial<Driver<never>> | null;
  return (
    typeof d === 'object' &&
    d !== null &&
    typeof d.launch === 'function' &&
    typeof d.name === 'string' &&
    Array.isArray(d.platforms)
  );
}

function isDriverPackage(value: unknown): value is DriverPackage {
  const p = value as Partial<DriverPackage> | null;
  return (
    typeof p === 'object' &&
    p !== null &&
    typeof p.packageName === 'string' &&
    p.packageName !== '' &&
    typeof p.exportName === 'string' &&
    p.exportName !== '' &&
    (p.importModule === undefined || typeof p.importModule === 'function')
  );
}

/**
 * Registers a driver under a platform name, replacing any earlier one with
 * that name (the built-in `web`, `chromium`, `firefox` and `android` included). Names are
 * lower case: letters, digits and `-`. This is the driver part of the plugin
 * API (RUN-6).
 *
 * @param name - What `launch({ platform })` and `use.platform` in
 *   `prism.config.ts` call it, for example `web`.
 * @param source - The driver, or a {@link DriverPackage} to import it from on
 *   first use.
 * @returns A function that restores the previous registration (or removes
 *   the name if there was none).
 * @throws PrismError `invalid-request` for a bad name or source.
 *
 * @example
 * ```ts
 * import { launch, registerDriver } from '@prismtest/core';
 * import { chromium } from '@prismtest/web';
 *
 * const restore = registerDriver('web', chromium); // use this exact copy of the driver
 * const app = await launch({ platform: 'web' });
 * await app.close();
 * restore();
 * ```
 */
export function registerDriver(name: string, source: DriverSource): () => void {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new PrismError({
      code: 'invalid-request',
      message: `registerDriver() needs a lower-case name of letters, digits and "-", for example "web" or "my-farm", but got ${JSON.stringify(name)}.`,
      details: { param: 'name' },
    });
  }
  if (!isDriver(source) && !isDriverPackage(source)) {
    throw new PrismError({
      code: 'invalid-request',
      message: `registerDriver("${name}") needs a Driver ({ name, platforms, launch }) or a package ({ packageName, exportName, importModule? }).`,
      details: { param: 'source' },
    });
  }
  // A plugin author learns about a bad options schema here, not at the first launch.
  if (isDriver(source)) checkDriverSchema(source);
  return register(name, source);
}

function register(name: string, source: DriverSource): () => void {
  const previous = registry.get(name);
  const entry: Entry = { source };
  registry.set(name, entry);
  return () => {
    // Only undo this registration: a later one stays.
    if (registry.get(name) !== entry) return;
    if (previous === undefined) registry.delete(name);
    else registry.set(name, previous);
  };
}

/**
 * The registered platform names, sorted.
 *
 * @example
 * ```ts
 * import { registeredDrivers } from '@prismtest/core';
 *
 * registeredDrivers(); // ['android', 'chromium', 'firefox', 'web']
 * ```
 */
export function registeredDrivers(): string[] {
  return [...registry.keys()].sort();
}

/**
 * The option names declared (`Driver.options`) by the drivers this process
 * knows: registered driver objects and packages already loaded. Keys a
 * schema adds to `app` are listed as `app.<key>`. Lenient checks never take
 * these for typos (launch.md §9.3). Internal.
 */
export function declaredOptionNames(): Set<string> {
  const names = new Set<string>();
  for (const entry of registry.values()) {
    const driver = isDriver(entry.source) ? entry.source : entry.driver;
    for (const [key, declared] of Object.entries(driver?.options ?? {})) {
      if (key !== 'app') {
        names.add(key);
        continue;
      }
      const type = typeof declared === 'object' && 'type' in declared ? declared.type : declared;
      if (typeof type !== 'object' || !('object' in type)) continue;
      for (const added of Object.keys(type.object)) names.add(`app.${added}`);
    }
  }
  return names;
}

/**
 * Returns the driver registered under `name`, importing its package on first
 * use. Plugin authors use it to wrap a driver; tests use `launch()`.
 *
 * @throws PrismError `invalid-request` for an unknown name (listing the known
 *   ones); `unsupported` when the driver's package is not installed or does not
 *   export a driver.
 *
 * @example
 * ```ts
 * import { resolveDriver } from '@prismtest/core';
 *
 * const driver = await resolveDriver('web');
 * driver.name; // '@prismtest/web'
 * ```
 */
export async function resolveDriver(name: string): Promise<Driver<never>> {
  const entry = registry.get(name);
  if (entry === undefined) {
    throw new PrismError({
      code: 'invalid-request',
      message: `No driver is registered for platform "${name}".${suggest(name)} Known platforms: ${registeredDrivers().join(', ')}. A plugin adds one with registerDriver("${name}", driver).`,
      details: { param: 'platform', platform: name },
    });
  }
  if (isDriver(entry.source)) return entry.source;
  const source = entry.source;
  entry.loaded ??= load(name, source);
  try {
    const driver = await entry.loaded;
    entry.driver = driver;
    return driver;
  } catch (error) {
    // Not cached: installing the package, or registering a driver, fixes it without a restart.
    entry.loaded = undefined;
    throw error;
  }
}

async function load(name: string, source: DriverPackage): Promise<Driver<never>> {
  const install = `npm install --save-dev ${source.packageName} (or pnpm add -D, yarn add -D)`;
  let module: unknown;
  try {
    module = await (source.importModule ?? (() => import(/* @vite-ignore */ source.packageName)))();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    const missing =
      (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') &&
      message.includes(source.packageName);
    throw new PrismError({
      code: 'unsupported',
      message: missing
        ? `Platform "${name}" needs the package ${source.packageName}, which is not installed (or not resolvable from @prismtest/core). Install it with: ${install}. If it is installed, import "prismtest" in your tests, which registers its bundled drivers, or call registerDriver("${name}", driver) with the driver object.`
        : `Could not load ${source.packageName} for platform "${name}": ${message}`,
      details: { feature: 'driver', platform: name, package: source.packageName },
      cause: error,
    });
  }
  const driver = (module as Record<string, unknown> | null)?.[source.exportName];
  if (!isDriver(driver)) {
    throw new PrismError({
      code: 'unsupported',
      message: `${source.packageName} does not export a driver named "${source.exportName}", so platform "${name}" cannot be launched yet. Update ${source.packageName}, or register a driver with registerDriver("${name}", driver).`,
      details: { feature: 'driver', platform: name, package: source.packageName },
    });
  }
  checkDriverSchema(driver);
  return driver;
}

/**
 * Internal, for `prismtest`: replaces the registration of `name` only while
 * it still holds core's built-in entry. `prismtest` uses it to point the
 * built-in names at imports from its own dependencies without overwriting a
 * driver a plugin registered first (a test file that imports its plugin
 * before `prismtest`). Plugins call {@link registerDriver} instead.
 *
 * @param name - A built-in name: `web`, `chromium` or `android`.
 * @param source - The driver, or the package to import it from.
 * @returns `true` when it replaced the built-in entry; `false` when the name
 *   was registered by someone else (or removed), which is left as it is.
 *
 * @internal
 *
 * @example
 * ```ts
 * import { replaceBuiltinDriver } from '@prismtest/core';
 *
 * replaceBuiltinDriver('web', {
 *   packageName: '@prismtest/web',
 *   exportName: 'chromium',
 *   importModule: () => import('@prismtest/web'),
 * }); // true, unless a plugin registered 'web' first
 * ```
 */
export function replaceBuiltinDriver(name: string, source: DriverSource): boolean {
  const current = registry.get(name);
  if (current === undefined || !builtinEntries.has(current)) return false;
  if (!isDriver(source) && !isDriverPackage(source)) {
    throw new PrismError({
      code: 'invalid-request',
      message: `replaceBuiltinDriver("${name}") needs a Driver ({ name, platforms, launch }) or a package ({ packageName, exportName, importModule? }).`,
      details: { param: 'source' },
    });
  }
  // Like registerDriver: a bad options schema fails here, not at the first launch.
  if (isDriver(source)) checkDriverSchema(source);
  register(name, source);
  // Still core's default: a later replaceBuiltinDriver (a second copy of prismtest) may update it.
  const replaced = registry.get(name);
  if (replaced !== undefined) builtinEntries.add(replaced);
  return true;
}

/** The closest registered name: a typo (edit distance <= 2) or the same first four letters. */
function suggest(name: string): string {
  const best = closestName(name, registeredDrivers());
  return best === undefined ? '' : ` Did you mean "${best}"?`;
}

/** Test helper: back to the built-in registrations. */
export function resetDriverRegistry(): void {
  registry = builtins();
}
