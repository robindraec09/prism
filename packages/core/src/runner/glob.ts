import type { Dirent } from 'node:fs';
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
 * `testMatch` and none of `testIgnore`. The tree is walked by hand and
 * pruned before reading: `node_modules`, directories whose name starts with
 * `.` (`.git`, …) and directories that `testIgnore` covers are never
 * entered, and subdirectories that cannot be read (`EACCES`, `EPERM`) are
 * skipped. Returns absolute paths, sorted by their `/`-separated path
 * relative to `testDir`, so the order (and sharding) is the same on every
 * operating system.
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
  const found: { abs: string; rel: string }[] = [];

  const walk = async (dir: string, relDir: string, top: boolean): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (!top && (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT')) return;
      throw new PrismError({
        code: 'invalid-request',
        message: `Cannot read the test directory ${dir}: ${(error as Error).message}. Check testDir; relative paths are resolved from ${process.cwd()}.`,
        details: { param: 'testDir', value: dir },
        cause: error,
      });
    }
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDir(entry.name)) continue;
        // `skip/**` matches "skip/" and anything below: prune the whole directory.
        if (ignore.some((re) => re.test(`${rel}/`))) continue;
        await walk(abs, rel, false);
      } else if (entry.isFile()) {
        if (!match.some((re) => re.test(rel))) continue;
        if (ignore.some((re) => re.test(rel))) continue;
        found.push({ abs, rel });
      }
    }
  };
  await walk(testDir, '', true);
  return found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)).map((f) => f.abs);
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
