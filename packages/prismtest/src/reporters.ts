import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { Reporter } from '@prismtest/core';

import type { ReporterSpec } from './config.js';
import { UsageError, didYouMean } from './errors.js';
import { listReporter } from './list-reporter.js';

/**
 * Reporters known by a short name: the package that holds each one and the
 * factory it exports. `list` is built in.
 */
export const KNOWN_REPORTERS: Readonly<
  Record<string, { readonly module: string; readonly export: string }>
> = {
  junit: { module: '@prismtest/reporter-junit', export: 'junitReporter' },
  html: { module: '@prismtest/reporter-html', export: 'htmlReporter' },
};

/** Names that need no path or package: `list` and the {@link KNOWN_REPORTERS}. */
export const BUILT_IN_REPORTER_NAMES: readonly string[] = ['list', ...Object.keys(KNOWN_REPORTERS)];

/** How reporter modules are imported; replaced in tests. */
export type ReporterImporter = (url: string) => Promise<unknown>;

const nativeImport: ReporterImporter = (url) => import(/* @vite-ignore */ url);

/** Options of {@link loadReporters}. */
export interface LoadReportersOptions {
  /**
   * Where relative paths of the config and project packages are resolved
   * from: the config file's directory. Command-line paths are made absolute
   * from the working directory first, by {@link chooseReporters}.
   */
  readonly rootDir: string;
  /** Options for the built-in `list` reporter (where it writes). */
  readonly list?: Parameters<typeof listReporter>[0];
  readonly importModule?: ReporterImporter;
}

/**
 * Picks the reporter list for a run: the `--reporter` names when given, else
 * the config's list, else `['list']`. A command-line name that the config
 * also lists takes the config's entry (and its options, and its paths, which
 * resolve from the config file's directory). Any other command-line path is
 * made absolute from `cwd`, like `--config` and file filters.
 *
 * @example
 * ```ts
 * chooseReporters(['junit', './r.mjs'], ['list', ['junit', { outputFile: 'out.xml' }]], '/repo');
 * // [['junit', { outputFile: 'out.xml' }], '/repo/r.mjs']
 * ```
 */
export function chooseReporters(
  cli: readonly string[] | undefined,
  config: readonly ReporterSpec[] | undefined,
  cwd: string = process.cwd(),
): ReporterSpec[] {
  if (cli === undefined) return [...(config ?? ['list'])];
  return cli.map((name) => {
    const configured = (config ?? []).find(
      (spec) => spec === name || (isNamed(spec) && spec[0] === name),
    );
    if (configured !== undefined) return configured;
    return isPath(name) && !name.startsWith('file:') ? resolve(cwd, name) : name;
  });
}

/**
 * Turns reporter specs into reporter objects: built-in names, known packages
 * (`junit` is `@prismtest/reporter-junit`), other packages and paths to
 * modules whose default export is a reporter or a function returning one.
 *
 * @throws UsageError when a module is missing or does not export a reporter.
 *
 * @example
 * ```ts
 * const reporters = await loadReporters(['list', ['junit', { outputFile: 'junit.xml' }]], {
 *   rootDir: process.cwd(),
 * });
 * ```
 */
export async function loadReporters(
  specs: readonly ReporterSpec[],
  options: LoadReportersOptions,
): Promise<Reporter[]> {
  const out: Reporter[] = [];
  for (const spec of specs) {
    if (typeof spec === 'string') out.push(await loadOne(spec, undefined, options));
    else if (isNamed(spec)) out.push(await loadOne(spec[0], spec[1], options));
    else out.push(spec);
  }
  return out;
}

function isNamed(spec: ReporterSpec): spec is readonly [name: string, options?: unknown] {
  return Array.isArray(spec);
}

async function loadOne(
  name: string,
  reporterOptions: unknown,
  options: LoadReportersOptions,
): Promise<Reporter> {
  if (name === 'list') {
    return listReporter({ ...options.list, ...(reporterOptions as object | undefined) });
  }
  const known = Object.hasOwn(KNOWN_REPORTERS, name) ? KNOWN_REPORTERS[name] : undefined;
  if (known === undefined && !isPath(name) && !isReporterPackage(name)) {
    // A bare word is not imported as an npm package: `dot` or `json` could load an unrelated
    // package that happens to be installed, and the error would suggest installing it.
    throw new UsageError(
      `Unknown reporter "${name}".${didYouMean(name, BUILT_IN_REPORTER_NAMES)} Built-in reporters: ${BUILT_IN_REPORTER_NAMES.join(', ')}. A custom reporter is a path (./reporters/slack.mjs), a scoped package (@acme/prism-reporter) or a package named prism-reporter-*.`,
    );
  }
  const specifier = known?.module ?? name;
  const what = known === undefined ? `The reporter "${name}"` : `The "${name}" reporter`;
  const module = await importReporter(specifier, what, options);
  const exportName = known?.export ?? 'default';
  const exported = (module as Record<string, unknown>)[exportName];
  let reporter: unknown = exported;
  if (typeof exported === 'function') {
    try {
      reporter = await (exported as (o: unknown) => unknown)(reporterOptions);
    } catch (error) {
      throw new UsageError(
        `${what} could not be created: ${error instanceof Error ? error.message : String(error)}. Check its options in the config.`,
        { cause: error },
      );
    }
  }
  if (typeof reporter !== 'object' || reporter === null) {
    throw new UsageError(
      `${what} (${specifier}) has no usable ${exportName === 'default' ? 'default export' : `export "${exportName}"`}: it must be a reporter object or a function that returns one, such as export default (options) => ({ onEnd(result) { … } }).`,
    );
  }
  return reporter as Reporter;
}

/** Bare names imported as packages: scoped (`@acme/x`) or `prism-reporter-*`. */
function isReporterPackage(name: string): boolean {
  return /^@[^/]+\/[^/]+/.test(name) || name.startsWith('prism-reporter-');
}

function isPath(specifier: string): boolean {
  return specifier.startsWith('.') || isAbsolute(specifier) || specifier.startsWith('file:');
}

async function importReporter(
  specifier: string,
  what: string,
  options: LoadReportersOptions,
): Promise<unknown> {
  const load = options.importModule ?? nativeImport;
  if (isPath(specifier)) {
    const file = specifier.startsWith('file:')
      ? fileURLToPath(specifier)
      : resolve(options.rootDir, specifier);
    if (!existsSync(file)) {
      throw new UsageError(
        `${what} is a path, but ${file} does not exist. Paths in the config are resolved from its directory (${options.rootDir}); paths given with --reporter from the current directory.`,
      );
    }
    try {
      return await load(pathToFileURL(file).href);
    } catch (error) {
      throw loadError(what, specifier, error);
    }
  }
  // The project's node_modules first (the user installed it), then prismtest's own dependencies.
  let fromProject: string | undefined;
  try {
    fromProject = resolveFromProject(specifier, options.rootDir);
  } catch (error) {
    throw loadError(what, specifier, error);
  }
  try {
    return await load(fromProject ?? specifier);
  } catch (error) {
    if (fromProject === undefined && isNotFound(error, specifier)) {
      throw new UsageError(
        `${what} needs the package ${specifier}, which is not installed. Install it with: npm install --save-dev ${packageName(specifier)} (or pnpm add -D, yarn add -D).`,
        { cause: error },
      );
    }
    throw loadError(what, specifier, error);
  }
}

function loadError(what: string, specifier: string, error: unknown): UsageError {
  const message = error instanceof Error ? error.message : String(error);
  return new UsageError(`${what} (${specifier}) failed to load: ${message}`, { cause: error });
}

/** Is `error` "this very module was not found" (not a missing import inside it)? */
function isNotFound(error: unknown, specifier: string): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false;
  const message = error instanceof Error ? error.message : '';
  return message.includes(packageName(specifier));
}

/** `@scope/name/sub` → `@scope/name`; `name/sub` → `name`. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

/**
 * Finds a package in `node_modules` directories from `rootDir` upwards and
 * returns the file URL of its entry. Undefined when no such package directory
 * exists, so the caller falls back to prismtest's own dependencies.
 *
 * Resolution, in order:
 * 1. The package's `exports` for `.` or the exact subpath (`./sub`), with the
 *    `import`, `node` or `default` condition (nested conditions and arrays
 *    included), else `main`, else `index.js`. This finds ESM-only packages
 *    that Node's `require` resolution would reject.
 * 2. Otherwise Node's CommonJS resolution from `rootDir` (`createRequire`),
 *    which adds `exports` patterns (`./*`), `require`-only packages and
 *    extension guessing for subpaths without `exports`.
 *
 * Limits: an `exports` pattern or subpath offered only under `import` is not
 * found (step 1 matches exact keys only, step 2 does not use `import`), and
 * neither step reads `imports` or custom conditions. Such a package can still
 * be used through a path to its file.
 *
 * @throws Error when the package exists but neither step finds its entry.
 */
export function resolveFromProject(specifier: string, rootDir: string): string | undefined {
  const name = packageName(specifier);
  const subpath = `.${specifier.slice(name.length)}`;
  for (let dir = resolve(rootDir); ; dir = dirname(dir)) {
    const pkgDir = join(dir, 'node_modules', name);
    const manifest = join(pkgDir, 'package.json');
    if (existsSync(manifest)) {
      const target = entryOf(manifest, subpath);
      if (target !== undefined) return pathToFileURL(join(pkgDir, target)).href;
      try {
        return pathToFileURL(createRequire(join(rootDir, 'noop.js')).resolve(specifier)).href;
      } catch {
        throw new Error(
          `found ${pkgDir}, but no entry for "${subpath}" in its package.json (exports with an import, node, default or require condition, or main). Use a path to the reporter file instead.`,
        );
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

const CONDITIONS = ['import', 'node', 'default'];

function pick(target: unknown): string | undefined {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (const t of target) {
      const found = pick(t);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof target === 'object' && target !== null) {
    for (const [condition, value] of Object.entries(target)) {
      if (CONDITIONS.includes(condition)) {
        const found = pick(value);
        if (found !== undefined) return found;
      }
    }
  }
  return undefined;
}

function entryOf(manifest: string, subpath: string): string | undefined {
  let pkg: { exports?: unknown; main?: unknown };
  try {
    pkg = JSON.parse(readFileSync(manifest, 'utf8')) as typeof pkg;
  } catch {
    return undefined;
  }
  const { exports } = pkg;
  if (exports !== undefined && exports !== null) {
    const map =
      typeof exports === 'object' &&
      !Array.isArray(exports) &&
      Object.keys(exports).some((k) => k.startsWith('.'))
        ? (exports as Record<string, unknown>)
        : { '.': exports };
    return pick(map[subpath]);
  }
  if (subpath !== '.') {
    // An exact file only; extension guessing is left to the createRequire step.
    const file = join(dirname(manifest), subpath);
    return existsSync(file) && statSync(file).isFile() ? subpath : undefined;
  }
  if (typeof pkg.main === 'string') return pkg.main;
  const index = join(dirname(manifest), 'index.js');
  return existsSync(index) && statSync(index).isFile() ? 'index.js' : undefined;
}
