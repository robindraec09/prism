import { existsSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { checkApiConfig, type ApiConfig } from '@prismtest/api';
import {
  checkLaunchOptions,
  isPrismError,
  type LaunchConfig,
  type Reporter,
  type RunConfig,
  type Shard,
} from '@prismtest/core';

import { UsageError, didYouMean } from './errors.js';

/**
 * A reporter in the config: a name (`'list'`, `'junit'`, `'html'`, a package
 * or a path to a module), a name with options, or a reporter object.
 *
 * @example
 * ```ts
 * import type { ReporterSpec } from 'prismtest';
 *
 * const reporters: ReporterSpec[] = [
 *   'list',
 *   ['junit', { outputFile: 'test-results/junit.xml' }],
 *   './reporters/slack.mjs',
 *   { onEnd: (result) => console.log(result.status) },
 * ];
 * ```
 */
export type ReporterSpec = string | readonly [name: string, options?: unknown] | Reporter;

/**
 * One project in the config: the same tests with other launch settings, for
 * example one project per browser or device (runner.md §5.3). `prism test`
 * runs every project; `--project <name>` (repeatable) selects some.
 *
 * @example
 * ```ts
 * // prism.config.ts
 * import { defineConfig } from 'prismtest';
 *
 * export default defineConfig({
 *   use: { baseUrl: 'http://localhost:3000' },
 *   projects: [
 *     { name: 'chromium', use: { platform: 'web', headless: true } },
 *     { name: 'pixel', use: { platform: 'android', device: 'emulator-5554' } },
 *     { name: 'api', testMatch: 'api/**\/*.test.ts' },
 *   ],
 * });
 * ```
 */
export interface ProjectConfig {
  /** Unique, non-empty; shown in reports and selected with `--project`. */
  readonly name: string;
  /** Laid over the top-level `use` key by key; checked like it, including the driver's options. */
  readonly use?: LaunchConfig & { readonly api?: ApiConfig };
  /** Globs relative to `testDir` for this project. Default: the top-level `testMatch`. */
  readonly testMatch?: string | readonly string[];
}

/**
 * The `prism.config.ts` file: how `prism test` finds and runs tests. Every
 * option is optional; command-line flags override them.
 *
 * @example
 * ```ts
 * // prism.config.ts
 * import { defineConfig } from 'prismtest';
 *
 * export default defineConfig({
 *   testDir: 'tests',
 *   retries: process.env.CI ? 2 : 0,
 *   reporters: ['list', ['junit', { outputFile: 'test-results/junit.xml' }]],
 *   secrets: [process.env.API_TOKEN],
 * });
 * ```
 */
export interface PrismConfig {
  /** Where to look for test files, relative to the config file. Default: the config file's directory. */
  readonly testDir?: string;
  /** Globs relative to `testDir`. Default: `**\/*.{test,spec}.{ts,mts,cts,js,mjs,cjs}`. */
  readonly testMatch?: string | readonly string[];
  /** Globs relative to `testDir` to leave out. Default: `**\/node_modules/**`. */
  readonly testIgnore?: string | readonly string[];
  /** Worker processes. Default: half the CPUs, at least 1. `--workers` overrides it. */
  readonly workers?: number;
  /** Retries of a failed test. Default: 0. `--retries` overrides it. */
  readonly retries?: number;
  /** Time limit of each test phase in ms; 0 means none. Default: 30 000. `--timeout` overrides it. */
  readonly timeoutMs?: number;
  /** Auto-wait timeout of actions in ms. */
  readonly actionTimeoutMs?: number;
  /** Timeout of retrying assertions in ms. */
  readonly expectTimeoutMs?: number;
  /** Fail the run on `test.only`. Default: `true` when `CI` is set. `--forbid-only` sets it. */
  readonly forbidOnly?: boolean;
  /** Run only tests whose describe and test titles match. `--grep` overrides it. */
  readonly grep?: RegExp | string;
  /** Run only this shard of the files. `--shard 1/4` overrides it. */
  readonly shard?: Shard;
  /** Reporters. Default: `['list']`. `--reporter` replaces the list. */
  readonly reporters?: readonly ReporterSpec[];
  /** Text to mask in every report. `undefined` and empty entries are dropped. */
  readonly secrets?: readonly (string | undefined)[];
  /**
   * The most cookie `name=value` pairs each test worker keeps for masking.
   * Past it, new cookies are masked only in cookie objects and headers, and
   * the run warns once (`PRISM_COOKIE_PAIR_CAP`). Raise it when tests
   * register many distinct cookies. Load tests do not read this file: give
   * `loadTest()` or `runLoadTest` their own `maxCookiePairs`. Default: 10 000.
   */
  readonly maxCookiePairs?: number;
  /** Extra Node.js flags for the worker processes. */
  readonly execArgv?: readonly string[];
  /** How long a worker may block its event loop before it is killed, in ms. */
  readonly workerWatchdogMs?: number;
  /**
   * What the `app` fixture launches, and the defaults of every `launch()`
   * call: `platform` (`web`, `chromium`, `android`), `headless`, `baseUrl`,
   * `device`, `app`, `timeoutMs`, plus driver options such as
   * `executablePath` or `viewport`, checked against the options the
   * platform's driver declares (a typo such as `headles` stops the run with
   * a "did you mean"). Plain data only. Options passed to
   * `launch()` win. `api` configures the `api` fixture (`baseUrl`, which
   * defaults to `use.baseUrl`, `headers`, `timeoutMs`, `cookies`,
   * `maskHeaders`); it is never passed to a driver.
   *
   * @example
   * ```ts
   * export default defineConfig({
   *   use: {
   *     platform: 'web',
   *     headless: !process.env.HEADED,
   *     baseUrl: 'http://localhost:3000',
   *     api: { baseUrl: 'http://localhost:3000/api' },
   *   },
   * });
   * ```
   */
  readonly use?: LaunchConfig & { readonly api?: ApiConfig };
  /**
   * Run the tests once per project, each with its own `use` (laid over the
   * top-level `use`) and optional `testMatch`. `--project <name>` runs only
   * some of them. Reports show the project of every test.
   *
   * @example
   * ```ts
   * export default defineConfig({
   *   projects: [
   *     { name: 'chromium', use: { platform: 'web' } },
   *     { name: 'firefox', use: { platform: 'firefox' } },
   *   ],
   * });
   * ```
   */
  readonly projects?: readonly ProjectConfig[];
}

/**
 * Returns `config` unchanged. Use it as the default export of
 * `prism.config.ts` to get types and editor completion.
 *
 * @param config - The configuration.
 * @returns The same object.
 *
 * @example
 * ```ts
 * // prism.config.ts
 * import { defineConfig } from 'prismtest';
 *
 * export default defineConfig({ testDir: 'tests', workers: 4 });
 * ```
 */
export function defineConfig(config: PrismConfig): PrismConfig {
  return config;
}

/** Config file names `prism test` looks for in the current directory. */
export const CONFIG_FILE_NAMES = [
  'prism.config.ts',
  'prism.config.mts',
  'prism.config.js',
  'prism.config.mjs',
] as const;

const REPORTER_METHODS = ['onBegin', 'onTestBegin', 'onTestEnd', 'onOutput', 'onError', 'onEnd'];

type Check = (value: unknown, name: string, where: string) => void;

function bad(where: string, name: string, expected: string, value: unknown, hint: string): never {
  throw new UsageError(
    `Invalid ${where}: "${name}" must be ${expected}, but got ${describe(value)}. ${hint}`,
  );
}

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value !== 'object') return String(value);
  return Array.isArray(value) ? 'an array' : value instanceof RegExp ? String(value) : 'an object';
}

const whole =
  (min: number, example: string): Check =>
  (v, name, where) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
      bad(where, name, `a whole number >= ${min}`, v, `For example: ${name}: ${example}.`);
    }
  };

const ms: Check = (v, name, where) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    bad(where, name, 'a number of milliseconds >= 0', v, `For example: ${name}: 30_000.`);
  }
};

const text: Check = (v, name, where) => {
  if (typeof v !== 'string' || v === '') {
    bad(where, name, 'a non-empty string', v, `For example: ${name}: 'tests'.`);
  }
};

const globs: Check = (v, name, where) => {
  const ok =
    (typeof v === 'string' && v !== '') ||
    (Array.isArray(v) && v.every((g) => typeof g === 'string' && g !== ''));
  if (!ok) {
    bad(where, name, 'a glob or an array of globs', v, `For example: ${name}: '**/*.test.ts'.`);
  }
};

const strings: Check = (v, name, where) => {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) {
    bad(
      where,
      name,
      'an array of strings',
      v,
      `For example: ${name}: ['--max-old-space-size=4096'].`,
    );
  }
};

const CHECKS: Readonly<Record<keyof PrismConfig, Check>> = {
  testDir: text,
  testMatch: globs,
  testIgnore: globs,
  workers: whole(1, '4'),
  retries: whole(0, '2'),
  timeoutMs: ms,
  actionTimeoutMs: ms,
  expectTimeoutMs: ms,
  workerWatchdogMs: ms,
  forbidOnly: (v, name, where) => {
    if (typeof v !== 'boolean')
      bad(where, name, 'true or false', v, 'For example: forbidOnly: !!process.env.CI.');
  },
  grep: (v, name, where) => {
    if (v instanceof RegExp) return;
    if (typeof v !== 'string' || v === '') {
      bad(where, name, 'a RegExp or a non-empty string', v, 'For example: grep: /@smoke/.');
    }
    try {
      new RegExp(v);
    } catch (error) {
      throw new UsageError(
        `Invalid ${where}: "grep" is not a valid regular expression: ${(error as Error).message}. Escape special characters such as ( [ + ? with a backslash.`,
      );
    }
  },
  shard: (v, name, where) => {
    const s = v as Partial<Shard> | null;
    const ok =
      typeof s === 'object' &&
      s !== null &&
      Number.isInteger(s.current) &&
      Number.isInteger(s.total) &&
      (s.total ?? 0) >= 1 &&
      (s.current ?? 0) >= 1 &&
      (s.current ?? 0) <= (s.total ?? 0);
    if (!ok) {
      bad(
        where,
        name,
        '{ current, total } with 1 <= current <= total',
        v,
        'For example: shard: { current: 1, total: 4 }.',
      );
    }
  },
  reporters: (v, name, where) => {
    if (!Array.isArray(v)) {
      bad(
        where,
        name,
        'an array',
        v,
        "For example: reporters: ['list', ['junit', { outputFile: 'junit.xml' }]].",
      );
    }
    v.forEach((spec: unknown, i: number) => checkReporterSpec(spec, `${name}[${i}]`, where));
  },
  secrets: (v, name, where) => {
    if (!Array.isArray(v) || v.some((s) => s !== undefined && typeof s !== 'string')) {
      bad(where, name, 'an array of strings', v, 'For example: secrets: [process.env.API_TOKEN].');
    }
  },
  maxCookiePairs: whole(1, '50_000'),
  execArgv: strings,
  use: checkUse,
  projects: (v, name, where) => {
    if (!Array.isArray(v) || v.length === 0) {
      bad(
        where,
        name,
        'a non-empty array of projects',
        v,
        "For example: projects: [{ name: 'chromium', use: { platform: 'web' } }].",
      );
    }
    const seen = new Set<string>();
    v.forEach((project: unknown, i: number) => {
      const at = `${name}[${i}]`;
      if (typeof project !== 'object' || project === null || Array.isArray(project)) {
        bad(
          where,
          at,
          'an object { name, use?, testMatch? }',
          project,
          "For example: { name: 'chromium' }.",
        );
      }
      for (const key of Object.keys(project)) {
        if (!(PROJECT_KEYS as readonly string[]).includes(key)) {
          throw new UsageError(
            `Invalid ${where}: "${at}" has the unknown key "${key}".${didYouMean(key, PROJECT_KEYS)} A project has ${PROJECT_KEYS.join(', ')}.`,
          );
        }
      }
      const p = project as { name?: unknown; use?: unknown; testMatch?: unknown };
      if (typeof p.name !== 'string' || p.name.trim() === '') {
        bad(where, `${at}.name`, 'a non-empty string', p.name, "For example: name: 'chromium'.");
      }
      if (seen.has(p.name)) {
        throw new UsageError(
          `Invalid ${where}: two projects are named "${p.name}". Project names must be unique, because --project and the reports tell projects apart by name.`,
        );
      }
      seen.add(p.name);
      const label = `${name}[${JSON.stringify(p.name)}]`;
      if (p.use !== undefined) checkUse(p.use, `${label}.use`, where);
      if (p.testMatch !== undefined) globs(p.testMatch, `${label}.testMatch`, where);
    });
  },
};

const PROJECT_KEYS = ['name', 'use', 'testMatch'] as const;

function checkUse(v: unknown, name: string, where: string): void {
  try {
    checkLaunchOptions(v, name, true);
    const api = (v as { api?: unknown }).api;
    if (api !== undefined) checkApiConfig(api, `${name}.api`);
  } catch (error) {
    if (!isPrismError(error)) throw error;
    throw new UsageError(`Invalid ${where}: ${error.message}`);
  }
}

function checkReporterSpec(spec: unknown, name: string, where: string): void {
  const hint =
    "Use a name ('list', 'junit', 'html', a path, a scoped package or prism-reporter-*), [name, options] or a reporter object.";
  if (typeof spec === 'string') {
    if (spec === '') bad(where, name, 'a reporter', spec, hint);
    return;
  }
  if (Array.isArray(spec)) {
    if (spec.length < 1 || spec.length > 2 || typeof spec[0] !== 'string' || spec[0] === '') {
      bad(where, name, 'a reporter', spec, hint);
    }
    return;
  }
  if (typeof spec !== 'object' || spec === null) bad(where, name, 'a reporter', spec, hint);
  for (const [key, value] of Object.entries(spec)) {
    if (REPORTER_METHODS.includes(key) && typeof value !== 'function') {
      bad(
        where,
        `${name}.${key}`,
        'a function',
        value,
        'Reporter methods are called with run events.',
      );
    }
  }
}

/**
 * Checks a config object: unknown keys (with the closest known key) and the
 * type of every value. `where` names the source in errors, for example
 * `prism.config.ts`.
 *
 * @throws UsageError with what is wrong and how to fix it.
 *
 * @example
 * ```ts
 * validateConfig({ retry: 2 }, 'prism.config.ts');
 * // UsageError: Unknown option "retry" in prism.config.ts. Did you mean "retries"? Known options: …
 * ```
 */
export function validateConfig(value: unknown, where: string): PrismConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new UsageError(
      `${where} must export a config object as its default export, but it exports ${describe(value)}. Use: export default defineConfig({ testDir: 'tests' });`,
    );
  }
  const known = Object.keys(CHECKS);
  for (const [key, v] of Object.entries(value)) {
    // Own keys only: "constructor" or "toString" must not find Object.prototype's functions.
    const check = Object.hasOwn(CHECKS, key) ? CHECKS[key as keyof PrismConfig] : undefined;
    if (check === undefined) {
      throw new UsageError(
        `Unknown option "${key}" in ${where}.${didYouMean(key, known)} Known options: ${known.join(', ')}.`,
      );
    }
    if (v !== undefined) check(v, key, where);
  }
  return value as PrismConfig;
}

/**
 * Turns a validated config into `runTests` options (without reporters),
 * resolving `testDir` from `rootDir`.
 *
 * @example
 * ```ts
 * toRunConfig({ testDir: 'tests', secrets: [undefined, 'tok3n'] }, '/repo');
 * // { testDir: '/repo/tests', secrets: ['tok3n'] }
 * ```
 */
export function toRunConfig(config: PrismConfig, rootDir: string): RunConfig {
  const { reporters: _reporters, secrets, testDir, ...rest } = config;
  const masked = (secrets ?? []).filter((s): s is string => s !== undefined && s !== '');
  return {
    ...rest,
    testDir: resolve(rootDir, testDir ?? '.'),
    ...(masked.length === 0 ? {} : { secrets: masked }),
  };
}

/** What {@link loadConfig} found. */
export interface LoadedConfig {
  readonly config: PrismConfig;
  /** The config file, absolute; undefined when there is none. */
  readonly file?: string;
  /** The directory relative paths in the config are resolved from. */
  readonly rootDir: string;
}

/** How {@link loadConfig} imports a module; replaced in tests. */
export type ModuleImporter = (url: string) => Promise<unknown>;

const nativeImport: ModuleImporter = (url) => import(/* @vite-ignore */ url);

/**
 * Finds and loads the config file: `explicit` (resolved from `cwd`) or the
 * one `prism.config.{ts,mts,js,mjs}` in `cwd`. No config file is fine: the
 * result is an empty config rooted at `cwd`.
 *
 * @throws UsageError when the file is missing, ambiguous, cannot be loaded or is invalid.
 *
 * @example
 * ```ts
 * const { config, file, rootDir } = await loadConfig({ cwd: process.cwd() });
 * ```
 */
export async function loadConfig(options: {
  readonly cwd: string;
  readonly explicit?: string;
  readonly importModule?: ModuleImporter;
  readonly nodeVersion?: string;
}): Promise<LoadedConfig> {
  const { cwd } = options;
  let file: string;
  if (options.explicit !== undefined) {
    file = resolve(cwd, options.explicit);
    if (!existsSync(file) || !statSync(file).isFile()) {
      throw new UsageError(
        `Config file ${file} not found. Check the --config path (relative paths start at ${cwd}).`,
      );
    }
  } else {
    const found = CONFIG_FILE_NAMES.filter((name) => existsSync(resolve(cwd, name)));
    if (found.length === 0) return { config: {}, rootDir: cwd };
    if (found.length > 1) {
      throw new UsageError(
        `Found ${found.join(' and ')} in ${cwd}; keep one, or pick one with --config ${found[0] ?? ''}.`,
      );
    }
    file = resolve(cwd, found[0] ?? '');
  }
  const where = basename(file);
  let module: unknown;
  try {
    module = await (options.importModule ?? nativeImport)(pathToFileURL(file).href);
  } catch (error) {
    throw new UsageError(loadFailure(file, error, options.nodeVersion ?? process.versions.node), {
      cause: error,
    });
  }
  const exported = (module as { default?: unknown } | null)?.default;
  if (exported === undefined) {
    throw new UsageError(
      `${where} has no default export. Use: export default defineConfig({ testDir: 'tests' });`,
    );
  }
  return { config: validateConfig(exported, where), file, rootDir: dirname(file) };
}

function loadFailure(file: string, error: unknown, nodeVersion: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'ERR_UNKNOWN_FILE_EXTENSION' && /\.[mc]?ts$/.test(file)) {
    return `Could not load ${file}: Node.js ${nodeVersion} does not strip TypeScript types by default (Node 22.18 and later do). Run with NODE_OPTIONS=--experimental-strip-types, upgrade Node.js, or rename the config to prism.config.mjs.`;
  }
  return `Could not load the config file ${file}: ${message}`;
}
