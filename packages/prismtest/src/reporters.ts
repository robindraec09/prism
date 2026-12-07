import { isAbsolute, resolve } from 'node:path';

import type { Reporter } from '@prismtest/core';
import { junitReporter } from '@prismtest/reporter-junit';

import type { ReporterName } from './args.js';
import type { ReporterSpec } from './config.js';
import { CliError } from './errors.js';
import { listReporter, type TextSink } from './list-reporter.js';

/** The package of the `html` reporter (P0-07b). */
export const HTML_REPORTER_PACKAGE = '@prismtest/reporter-html';

/**
 * Options of {@link createReporters}.
 *
 * @example
 * ```ts
 * import type { CreateReportersOptions } from 'prismtest';
 *
 * const options: CreateReportersOptions = { rootDir: process.cwd() };
 * ```
 */
export interface CreateReportersOptions {
  /** Relative `outputFile`/`outputDir` options are resolved from here (the config's directory). */
  readonly rootDir: string;
  /** Streams and environment for the `list` reporter. */
  readonly stdout?: TextSink;
  readonly stderr?: TextSink;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Loads a reporter package. Default: dynamic `import()`. Tests replace it. */
  readonly importModule?: (specifier: string) => Promise<unknown>;
}

/**
 * Turns reporter specs (from the config file or `--reporter`) into
 * `Reporter` objects. `html` is loaded only when named, from
 * `@prismtest/reporter-html`.
 *
 * @param specs - Names, `[name, options]` tuples or reporter objects. Default list: `['list']`.
 * @param options - Root directory, streams, module loader.
 * @returns Reporters, in order.
 * @throws {@link CliError} (`config`) when a reporter package is missing or invalid.
 *
 * @example
 * ```ts
 * import { createReporters, runTests } from 'prismtest';
 *
 * const reporters = await createReporters(['list', ['junit', { outputFile: 'junit.xml' }]], {
 *   rootDir: process.cwd(),
 * });
 * await runTests({ testDir: 'tests', reporters });
 * ```
 */
export async function createReporters(
  specs: readonly (ReporterSpec | ReporterName)[] | undefined,
  options: CreateReportersOptions,
): Promise<Reporter[]> {
  const out: Reporter[] = [];
  for (const spec of specs ?? ['list']) {
    if (typeof spec !== 'string' && !Array.isArray(spec)) {
      out.push(spec as Reporter);
      continue;
    }
    const [name, given = {}] = (typeof spec === 'string' ? [spec] : spec) as [
      ReporterName,
      Record<string, unknown>?,
    ];
    const reporterOptions = resolvePaths(given, options.rootDir);
    switch (name) {
      case 'list':
        out.push(
          listReporter({
            ...(options.stdout === undefined ? {} : { stdout: options.stdout }),
            ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
            ...(options.env === undefined ? {} : { env: options.env }),
            ...reporterOptions,
          }),
        );
        break;
      case 'junit':
        out.push(
          junitReporter({
            outputFile: resolve(options.rootDir, 'test-results/junit.xml'),
            ...reporterOptions,
          }),
        );
        break;
      case 'html':
        out.push(await loadHtmlReporter(reporterOptions, options));
        break;
      default:
        throw new CliError('config', `Unknown reporter "${String(name)}".`);
    }
  }
  return out;
}

async function loadHtmlReporter(
  reporterOptions: Record<string, unknown>,
  options: CreateReportersOptions,
): Promise<Reporter> {
  const load = options.importModule ?? ((specifier: string) => import(specifier));
  let module: unknown;
  try {
    module = await load(HTML_REPORTER_PACKAGE);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      throw new CliError(
        'config',
        `The html reporter needs ${HTML_REPORTER_PACKAGE}, which is not installed. Install it (npm install --save-dev ${HTML_REPORTER_PACKAGE}), or use other reporters, for example --reporter list,junit.`,
        { cause: error },
      );
    }
    throw new CliError(
      'config',
      `Could not load ${HTML_REPORTER_PACKAGE}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const exports = (module ?? {}) as { htmlReporter?: unknown; default?: unknown };
  const factory = exports.htmlReporter ?? exports.default;
  if (typeof factory !== 'function') {
    throw new CliError(
      'config',
      `${HTML_REPORTER_PACKAGE} does not export an htmlReporter(options) function. Check that its version matches prismtest.`,
    );
  }
  return (factory as (o: Record<string, unknown>) => Reporter)(reporterOptions);
}

/** Resolves `outputFile` and `outputDir` from the config's directory. */
function resolvePaths(options: Record<string, unknown>, rootDir: string): Record<string, unknown> {
  const out = { ...options };
  for (const key of ['outputFile', 'outputDir']) {
    const value = out[key];
    if (typeof value === 'string' && value !== '' && !isAbsolute(value)) {
      out[key] = resolve(rootDir, value);
    }
  }
  return out;
}
