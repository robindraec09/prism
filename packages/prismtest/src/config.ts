import { existsSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Reporter, RunConfig } from '@prismtest/core';
import type { JUnitReporterOptions } from '@prismtest/reporter-junit';

import type { ReporterName, TestArgs } from './args.js';
import { BUILTIN_REPORTERS } from './args.js';
import { CliError } from './errors.js';
import type { ListReporterOptions } from './list-reporter.js';

/**
 * One entry of `reporters` in a config file: a built-in reporter by name,
 * with options as a tuple, or a `Reporter` object (cli.md §3).
 *
 * @example
 * ```ts
 * import type { ReporterSpec } from 'prismtest';
 *
 * const reporters: ReporterSpec[] = [
 *   'list',
 *   ['junit', { outputFile: 'test-results/junit.xml' }],
 *   { onEnd: (result) => console.log(result.status) },
 * ];
 * ```
 */
export type ReporterSpec =
  | ReporterName
  | readonly ['list', ListReporterOptions?]
  | readonly ['junit', JUnitReporterOptions?]
  | readonly ['html', Readonly<Record<string, unknown>>?]
  | Reporter;

/**
 * The contents of `prism.config.ts`: the runner's options (`RunConfig`)
 * without `signal`, with `reporters` given as {@link ReporterSpec}s. Relative
 * paths (`testDir`, a reporter's `outputFile`) are resolved from the config
 * file's directory.
 *
 * @example
 * ```ts
 * import type { PrismConfig } from 'prismtest';
 *
 * const config: PrismConfig = { testDir: 'tests', retries: 1, reporters: ['list', 'junit'] };
 * ```
 */
export interface PrismConfig extends Omit<RunConfig, 'reporters' | 'signal'> {
  /** Default: `['list']`. `prism test --reporter` replaces this list. */
  readonly reporters?: readonly ReporterSpec[];
}

/**
 * Types a config file's default export. Returns its argument unchanged.
 *
 * @param config - The configuration.
 * @returns The same object.
 *
 * @example
 * ```ts
 * // prism.config.ts
 * import { defineConfig } from 'prismtest';
 *
 * export default defineConfig({
 *   testDir: 'tests',
 *   workers: 4,
 *   retries: process.env.CI ? 2 : 0,
 *   reporters: ['list', ['junit', { outputFile: 'test-results/junit.xml' }]],
 *   secrets: [process.env.API_TOKEN ?? ''],
 * });
 * ```
 */
export function defineConfig(config: PrismConfig): PrismConfig {
  return config;
}

/**
 * Config file names `prism test` looks for in the current directory, in this
 * order. Finding more than one is an error.
 *
 * @example
 * ```ts
 * import { CONFIG_FILE_NAMES } from 'prismtest';
 *
 * CONFIG_FILE_NAMES[0]; // 'prism.config.ts'
 * ```
 */
export const CONFIG_FILE_NAMES = [
  'prism.config.ts',
  'prism.config.mts',
  'prism.config.cts',
  'prism.config.js',
  'prism.config.mjs',
  'prism.config.cjs',
] as const;

/** Every key a config may have; `satisfies` keeps it in step with `PrismConfig`. */
const CONFIG_KEYS = Object.keys({
  testDir: true,
  testMatch: true,
  testIgnore: true,
  fileFilter: true,
  workers: true,
  retries: true,
  timeoutMs: true,
  actionTimeoutMs: true,
  expectTimeoutMs: true,
  forbidOnly: true,
  shard: true,
  reporters: true,
  secrets: true,
  execArgv: true,
  workerWatchdogMs: true,
} satisfies Record<keyof PrismConfig, true>);

/**
 * Finds the config file in `dir`.
 *
 * @param dir - Directory to look in.
 * @param exists - File check, for tests. Default: `fs.existsSync`.
 * @returns The absolute path, or `undefined` when there is none.
 * @throws {@link CliError} (`config`) when more than one is present.
 *
 * @example
 * ```ts
 * import { findConfigFile } from 'prismtest';
 *
 * const file = findConfigFile(process.cwd()); // '/repo/prism.config.ts' or undefined
 * ```
 */
export function findConfigFile(
  dir: string,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const found = CONFIG_FILE_NAMES.map((name) => join(dir, name)).filter((path) => exists(path));
  if (found.length > 1) {
    throw new CliError(
      'config',
      `Found more than one config file in ${dir}: ${found.map((f) => basename(f)).join(', ')}. Keep one, or choose one with --config.`,
    );
  }
  return found[0];
}

/**
 * A config file after loading: the config, where it came from, and the
 * directory relative paths are resolved from.
 *
 * @example
 * ```ts
 * import type { LoadedConfig } from 'prismtest';
 *
 * const none: LoadedConfig = { rootDir: process.cwd(), config: {} };
 * ```
 */
export interface LoadedConfig {
  /** Absolute path of the config file; absent when there is none. */
  readonly file?: string;
  /** The config file's directory, or the current directory without one. */
  readonly rootDir: string;
  readonly config: PrismConfig;
}

/**
 * Options of {@link loadConfig}.
 *
 * @example
 * ```ts
 * import type { LoadConfigOptions } from 'prismtest';
 *
 * const options: LoadConfigOptions = { cwd: process.cwd(), configPath: 'e2e/prism.config.ts' };
 * ```
 */
export interface LoadConfigOptions {
  /** The current directory. */
  readonly cwd: string;
  /** `--config`, relative to `cwd`. Without it, `cwd` is searched for {@link CONFIG_FILE_NAMES}. */
  readonly configPath?: string;
  /** Whether this Node.js can import `.ts` files. Default: `process.features.typescript`. */
  readonly typeStripping?: boolean;
}

/**
 * Finds, imports and validates the config file. No config file is fine: the
 * result is an empty config rooted at `cwd`.
 *
 * @param options - Current directory and `--config`.
 * @returns The validated config.
 * @throws {@link CliError} (`config`) when the file is missing, fails to load or is invalid.
 *
 * @example
 * ```ts
 * import { loadConfig } from 'prismtest';
 *
 * const { config, rootDir } = await loadConfig({ cwd: process.cwd() });
 * console.log(rootDir, config.workers);
 * ```
 */
export async function loadConfig(options: LoadConfigOptions): Promise<LoadedConfig> {
  let file: string | undefined;
  if (options.configPath !== undefined) {
    file = resolve(options.cwd, options.configPath);
    if (!existsSync(file)) {
      throw new CliError(
        'config',
        `The config file ${file} (from --config ${options.configPath}) does not exist. Check the path; it is relative to ${options.cwd}.`,
      );
    }
  } else {
    file = findConfigFile(options.cwd);
  }
  if (file === undefined) return { rootDir: options.cwd, config: {} };

  const ext = extname(file);
  const typeStripping = options.typeStripping ?? hasTypeStripping();
  if (/^\.[mc]?ts$/.test(ext) && !typeStripping) {
    throw new CliError(
      'config',
      `Cannot load ${file}: this Node.js (${process.version}) does not strip TypeScript types by default. ` +
        `Run with NODE_OPTIONS=--experimental-strip-types, use Node.js 22.18 or later, or rename it to ${basename(file, ext)}.mjs.`,
    );
  }
  let module: { default?: unknown };
  try {
    module = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new CliError('config', `Could not load the config file ${file}.\n${message}`, {
      cause: error,
    });
  }
  return { file, rootDir: dirname(file), config: validateConfig(module.default, file) };
}

/**
 * Checks the shape of a config file's default export: an object with known
 * keys and values of the right types. Number ranges are left to
 * `runTests`, which explains its own limits.
 *
 * @param value - The default export.
 * @param file - The file, for messages.
 * @returns The value, typed.
 * @throws {@link CliError} (`config`) naming the key, the value and what is expected.
 *
 * @example
 * ```ts
 * import { validateConfig } from 'prismtest';
 *
 * validateConfig({ worker: 4 }, 'prism.config.ts');
 * // CliError: prism.config.ts: unknown option "worker". Did you mean "workers"? …
 * ```
 */
export function validateConfig(value: unknown, file: string): PrismConfig {
  const fail = (message: string): never => {
    throw new CliError('config', `${file}: ${message}`);
  };
  if (value === undefined) {
    fail('no default export. Export the config: export default defineConfig({ ... }).');
  }
  if (!isRecord(value)) {
    fail(`the default export must be an object, but it is ${describe(value)}.`);
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.includes(key)) {
      const near = CONFIG_KEYS.find((k) => k.toLowerCase().startsWith(key.toLowerCase().slice(0, 4)));
      fail(
        `unknown option "${key}".${near === undefined ? '' : ` Did you mean "${near}"?`} Known options: ${CONFIG_KEYS.join(', ')}.`,
      );
    }
  }
  const check = (key: string, ok: (v: unknown) => boolean, expected: string) => {
    const v = config[key];
    if (v !== undefined && !ok(v)) fail(`option "${key}" must be ${expected}, but got ${describe(v)}.`);
  };
  const isString = (v: unknown) => typeof v === 'string';
  const isStrings = (v: unknown) => Array.isArray(v) && v.every(isString);
  const isNumber = (v: unknown) => typeof v === 'number';
  check('testDir', isString, 'a path');
  check('testMatch', (v) => isString(v) || isStrings(v), 'a glob or an array of globs');
  check('testIgnore', (v) => isString(v) || isStrings(v), 'a glob or an array of globs');
  check('fileFilter', isStrings, 'an array of strings');
  check('secrets', isStrings, 'an array of strings');
  check('execArgv', isStrings, 'an array of strings');
  check('forbidOnly', (v) => typeof v === 'boolean', 'true or false');
  for (const key of [
    'workers',
    'retries',
    'timeoutMs',
    'actionTimeoutMs',
    'expectTimeoutMs',
    'workerWatchdogMs',
  ]) {
    check(key, isNumber, 'a number');
  }
  check(
    'shard',
    (v) => isRecord(v) && isNumber(v['current']) && isNumber(v['total']),
    'an object like { current: 1, total: 4 }',
  );
  const reporters = config['reporters'];
  if (reporters !== undefined) {
    if (!Array.isArray(reporters)) {
      fail(`option "reporters" must be an array, but got ${describe(reporters)}.`);
    }
    (reporters as unknown[]).forEach((spec, i) => checkReporterSpec(spec, i, fail));
  }
  return config as PrismConfig;
}

function checkReporterSpec(spec: unknown, i: number, fail: (message: string) => never): void {
  const names = BUILTIN_REPORTERS.join(', ');
  const at = `reporters[${i}]`;
  if (typeof spec === 'string') {
    if (!(BUILTIN_REPORTERS as readonly string[]).includes(spec)) {
      fail(
        `${at} is "${spec}", which is not a built-in reporter (${names}). For your own reporter, import it in the config file and put the reporter object in the list.`,
      );
    }
    return;
  }
  if (Array.isArray(spec)) {
    const [name, options] = spec as unknown[];
    if (typeof name !== 'string' || !(BUILTIN_REPORTERS as readonly string[]).includes(name)) {
      fail(`${at} must start with a reporter name (${names}), but got ${describe(name)}.`);
    }
    if (spec.length > 2 || (options !== undefined && !isRecord(options))) {
      fail(`${at} must be [name] or [name, options object], for example ['junit', { outputFile: 'junit.xml' }].`);
    }
    return;
  }
  if (!isRecord(spec)) {
    fail(`${at} must be a reporter name, [name, options] or a reporter object, but got ${describe(spec)}.`);
  }
}

/**
 * Merges `prism test` flags over a loaded config into the options for
 * `runTests` (without reporters, which {@link createReporters} builds). Flags
 * win; `testDir` is resolved from the config's directory; positional
 * filters replace the config's `fileFilter`.
 *
 * @param loaded - From {@link loadConfig}.
 * @param args - From `parseTestArgs`.
 * @returns `RunConfig` for `runTests`, without `reporters` and `signal`.
 *
 * @example
 * ```ts
 * import { mergeRunConfig } from 'prismtest';
 *
 * mergeRunConfig(
 *   { rootDir: '/repo', config: { testDir: 'tests', workers: 4 } },
 *   { workers: 1, filters: [], help: false },
 * );
 * // { testDir: '/repo/tests', workers: 1 }
 * ```
 */
export function mergeRunConfig(loaded: LoadedConfig, args: TestArgs): RunConfig {
  const { reporters: _reporters, ...config } = loaded.config;
  const testDir = config.testDir ?? '.';
  return {
    ...config,
    testDir: isAbsolute(testDir) ? testDir : resolve(loaded.rootDir, testDir),
    ...(args.workers === undefined ? {} : { workers: args.workers }),
    ...(args.retries === undefined ? {} : { retries: args.retries }),
    ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    ...(args.shard === undefined ? {} : { shard: args.shard }),
    ...(args.forbidOnly === undefined ? {} : { forbidOnly: args.forbidOnly }),
    ...(args.filters.length === 0 ? {} : { fileFilter: args.filters }),
  };
}

function hasTypeStripping(): boolean {
  const features = process.features as { typescript?: unknown };
  return features.typescript === 'strip' || features.typescript === 'transform';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'object') return 'an object';
  return `${typeof value} ${String(value)}`;
}
