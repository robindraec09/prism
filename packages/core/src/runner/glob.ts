import { readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { PrismError } from '../driver/errors.js';

/** Default `testMatch` (runner.md §5.1). */
export const DEFAULT_TEST_MATCH: readonly string[] = ['**/*.{test,spec}.{ts,mts,cts,js,mjs,cjs}'];
/** Default `testIgnore`. */
export const DEFAULT_TEST_IGNORE: readonly string[] = ['**/node_modules/**'];

/**
 * Compiles a glob to a regular expression over `/`-separated relative paths.
 * Supports `**` (any number of path segments), `*` (anything but `/`), `?`
 * (one character but `/`) and `{a,b}` (alternatives, not nested). A leading
 * `./` is ignored.
 */
export function globToRegExp(glob: string): RegExp {
  let source = '';
  let i = glob.startsWith('./') ? 2 : 0;
  let inGroup = false;
  while (i < glob.length) {
    const c = glob.charAt(i);
    if (c === '*') {
      if (glob.charAt(i + 1) === '*') {
        const atStart = i === 0 || glob.charAt(i - 1) === '/';
        const atEnd = i + 2 === glob.length || glob.charAt(i + 2) === '/';
        if (atStart && atEnd) {
          if (i + 2 === glob.length) {
            source += '.*';
            i += 2;
          } else {
            // `**/` matches zero or more whole segments.
            source += '(?:[^/]*/)*';
            i += 3;
          }
          continue;
        }
        source += '[^/]*';
        i += 2;
        continue;
      }
      source += '[^/]*';
    } else if (c === '?') {
      source += '[^/]';
    } else if (c === '{' && !inGroup) {
      inGroup = true;
      source += '(?:';
    } else if (c === '}' && inGroup) {
      inGroup = false;
      source += ')';
    } else if (c === ',' && inGroup) {
      source += '|';
    } else {
      source += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
    }
    i++;
  }
  if (inGroup) {
    throw new PrismError({
      code: 'invalid-request',
      message: `The glob "${glob}" has a "{" without a matching "}". Close the group, for example "**/*.{test,spec}.ts".`,
      details: { param: 'glob', value: glob },
    });
  }
  return new RegExp(`^${source}$`);
}

/**
 * Lists test files under `testDir` whose path relative to it matches one of
 * `testMatch` and none of `testIgnore`. Skips `node_modules` and directories
 * whose name starts with `.`. Returns absolute paths, sorted.
 *
 * @param options - `testDir` (default `process.cwd()`), `testMatch`, `testIgnore`.
 * @returns Absolute file paths in a stable order.
 *
 * @example
 * ```ts
 * import { findTestFiles } from '@prismtest/core';
 *
 * const files = await findTestFiles({ testDir: 'tests', testMatch: '**\/*.test.ts' });
 * ```
 */
export async function findTestFiles(
  options: {
    readonly testDir?: string;
    readonly testMatch?: string | readonly string[];
    readonly testIgnore?: string | readonly string[];
  } = {},
): Promise<string[]> {
  const testDir = resolve(options.testDir ?? process.cwd());
  const match = toList(options.testMatch, DEFAULT_TEST_MATCH).map(globToRegExp);
  const ignore = toList(options.testIgnore, DEFAULT_TEST_IGNORE).map(globToRegExp);
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(testDir, { recursive: true, withFileTypes: true });
  } catch (error) {
    throw new PrismError({
      code: 'invalid-request',
      message: `Cannot read the test directory ${testDir}: ${(error as Error).message}. Check testDir; relative paths are resolved from ${process.cwd()}.`,
      details: { param: 'testDir', value: testDir },
      cause: error,
    });
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const abs = join(entry.parentPath, entry.name);
    const rel = toPosix(relative(testDir, abs));
    if (rel.split('/').some((part, i, all) => i < all.length - 1 && skipDir(part))) continue;
    if (!match.some((re) => re.test(rel))) continue;
    if (ignore.some((re) => re.test(rel))) continue;
    out.push(abs);
  }
  return out.sort();
}

function skipDir(name: string): boolean {
  return name === 'node_modules' || name.startsWith('.');
}

function toList(value: string | readonly string[] | undefined, fallback: readonly string[]) {
  if (value === undefined) return [...fallback];
  return typeof value === 'string' ? [value] : [...value];
}

/** `relative()` with `/` separators, so globs and IDs are the same on Windows. */
export function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

/** `file` relative to `testDir` with `/`; the absolute path when it is outside. */
export function relativeTo(testDir: string, file: string): string {
  const rel = relative(testDir, file);
  return rel.startsWith('..') || isAbsolute(rel) ? toPosix(file) : toPosix(rel);
}
