import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findTestFiles, globToRegExp, relativeTo } from './glob.js';

describe('globToRegExp', () => {
  it.each([
    ['**/*.test.ts', 'a.test.ts', true],
    ['**/*.test.ts', 'deep/er/a.test.ts', true],
    ['**/*.test.ts', 'a.test.tsx', false],
    ['*.test.ts', 'dir/a.test.ts', false],
    ['tests/**', 'tests/a/b.ts', true],
    ['tests/**/e2e/*.ts', 'tests/e2e/a.ts', true],
    ['tests/**/e2e/*.ts', 'tests/x/y/e2e/a.ts', true],
    ['**/*.{test,spec}.{ts,mjs}', 'a.spec.mjs', true],
    ['**/*.{test,spec}.{ts,mjs}', 'a.spec.js', false],
    ['a?.ts', 'ab.ts', true],
    ['a?.ts', 'a/.ts', false],
    ['./x/*.ts', 'x/a.ts', true],
    ['a+b(1).ts', 'a+b(1).ts', true],
    ['**/node_modules/**', 'node_modules/x/a.test.ts', true],
    ['**/foo**.ts', 'x/foobar.ts', true],
  ] as const)('%s matches %s: %s', (glob, path, expected) => {
    expect(globToRegExp(glob).test(path)).toBe(expected);
  });

  it('rejects an unclosed group with a fix', () => {
    expect(() => globToRegExp('**/*.{ts')).toThrow('has a "{" without a matching "}"');
  });
});

describe('findTestFiles', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-glob-'));
    for (const f of [
      'b.test.ts',
      'a.spec.mjs',
      'helper.ts',
      'nested/c.test.js',
      'node_modules/pkg/d.test.ts',
      '.hidden/e.test.ts',
      'skip/f.test.ts',
    ]) {
      await mkdir(join(dir, f, '..'), { recursive: true });
      await writeFile(join(dir, f), '');
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('finds test files by the default patterns, sorted, skipping node_modules and dot-directories', async () => {
    const files = await findTestFiles({ testDir: dir });
    expect(files.map((f) => relativeTo(dir, f))).toEqual([
      'a.spec.mjs',
      'b.test.ts',
      'nested/c.test.js',
      'skip/f.test.ts',
    ]);
  });

  it('applies testMatch and testIgnore', async () => {
    const files = await findTestFiles({
      testDir: dir,
      testMatch: ['**/*.test.ts', '**/*.test.js'],
      testIgnore: 'skip/**',
    });
    expect(files.map((f) => relativeTo(dir, f))).toEqual(['b.test.ts', 'nested/c.test.js']);
  });

  it('explains an unreadable testDir', async () => {
    await expect(findTestFiles({ testDir: join(dir, 'missing') })).rejects.toThrow(
      'Cannot read the test directory',
    );
  });
});
