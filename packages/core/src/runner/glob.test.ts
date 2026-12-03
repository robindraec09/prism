import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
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

  it('prunes ignored directories without reading them, and skips unreadable ones', async () => {
    // A directory that cannot be read: pruned by testIgnore, or skipped when unreadable.
    const locked = join(dir, 'locked');
    await mkdir(join(locked, 'inner'), { recursive: true });
    await writeFile(join(locked, 'inner', 'g.test.ts'), '');
    await chmod(locked, 0o000);
    try {
      const canRead = await readdir(locked).then(
        () => true,
        () => false,
      );
      const ignored = await findTestFiles({ testDir: dir, testIgnore: 'locked/**' });
      expect(ignored.map((f) => relativeTo(dir, f))).not.toContain('locked/inner/g.test.ts');
      if (!canRead) {
        // Running as a user who really cannot read it (not root): it is skipped, not fatal.
        const all = await findTestFiles({ testDir: dir });
        expect(all.map((f) => relativeTo(dir, f))).toContain('b.test.ts');
      }
    } finally {
      await chmod(locked, 0o755);
      await rm(locked, { recursive: true, force: true });
    }
  });

  it('sorts by the / relative path, so the order is the same on every OS', async () => {
    const files = await findTestFiles({ testDir: dir, testMatch: '**/*.{ts,js}' });
    const rel = files.map((f) => relativeTo(dir, f));
    expect(rel).toEqual([...rel].sort());
  });

  it('explains an unreadable testDir', async () => {
    await expect(findTestFiles({ testDir: join(dir, 'missing') })).rejects.toThrow(
      'Cannot read the test directory',
    );
  });
});
