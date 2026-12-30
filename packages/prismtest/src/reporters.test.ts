import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Reporter, RunResult, TestAttemptResult, TestCaseResult } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { UsageError } from './errors.js';
import { listReporter } from './list-reporter.js';
import { chooseReporters, loadReporters, resolveFromProject } from './reporters.js';

async function usageMessage(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return (error as Error).message;
  }
  throw new Error('expected a UsageError');
}

describe('chooseReporters', () => {
  it('defaults to list, else the config, else the command line with the config options', () => {
    expect(chooseReporters(undefined, undefined)).toEqual(['list']);
    const config = ['list', ['junit', { outputFile: 'out.xml' }]] as const;
    expect(chooseReporters(undefined, config)).toEqual([
      'list',
      ['junit', { outputFile: 'out.xml' }],
    ]);
    expect(chooseReporters(['junit', 'html'], config)).toEqual([
      ['junit', { outputFile: 'out.xml' }],
      'html',
    ]);
  });

  it('makes command-line paths absolute from cwd, unless the config lists the same entry', () => {
    const config = [['./r.mjs', { from: 'config' }], './plain.mjs'] as const;
    expect(
      chooseReporters(['./r.mjs', './plain.mjs', './other.mjs', 'list'], config, '/work'),
    ).toEqual([
      ['./r.mjs', { from: 'config' }],
      './plain.mjs',
      resolve('/work', 'other.mjs'),
      'list',
    ]);
  });
});

describe('loadReporters', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-reporters-'));
    const files: Record<string, string> = {
      'reporters/factory.mjs':
        'export default (options) => ({ name: "factory", options, onEnd() {} });\n',
      'reporters/object.mjs': 'export default { name: "object", onEnd() {} };\n',
      'reporters/none.mjs': 'export const x = 1;\n',
      'reporters/throws.mjs': 'export default () => { throw new Error("token missing"); };\n',
      'reporters/broken.mjs': 'import "./does-not-exist.mjs";\n',
      'node_modules/prism-reporter-slack/package.json': JSON.stringify({
        name: 'prism-reporter-slack',
        exports: { '.': { types: './index.d.ts', import: './esm/index.js' } },
      }),
      'node_modules/prism-reporter-slack/esm/index.js':
        'export default (options) => ({ name: "slack", options });\n',
      'node_modules/@acme/reporter/package.json': JSON.stringify({
        name: '@acme/reporter',
        main: 'main.js',
        type: 'module',
      }),
      'node_modules/@acme/reporter/main.js': 'export default { name: "acme" };\n',
      'node_modules/@prismtest/reporter-junit/package.json': JSON.stringify({
        name: '@prismtest/reporter-junit',
        type: 'module',
        exports: './fake.js',
      }),
      'node_modules/@prismtest/reporter-junit/fake.js':
        'export const junitReporter = (options) => ({ name: "project junit", options });\n',
      'app/.keep': '',
      // A bare, unscoped name that is not prism-reporter-* is never imported, even if installed.
      'node_modules/json/package.json': JSON.stringify({ name: 'json', main: 'index.js' }),
      'node_modules/json/index.js': 'throw new Error("an unrelated package was imported");\n',
      // require-only exports: found through createRequire.
      'node_modules/prism-reporter-cjs/package.json': JSON.stringify({
        name: 'prism-reporter-cjs',
        exports: { '.': { require: './index.cjs' } },
      }),
      'node_modules/prism-reporter-cjs/index.cjs':
        'module.exports = (options) => ({ name: "cjs", options });\n',
      // An exports pattern offered only under import: a documented limit.
      'node_modules/prism-reporter-pattern/package.json': JSON.stringify({
        name: 'prism-reporter-pattern',
        exports: { './*': { import: './lib/*.js' } },
      }),
      'node_modules/prism-reporter-pattern/lib/slack.js': 'export default {};\n',
    };
    for (const [name, content] of Object.entries(files)) {
      await mkdir(join(dir, name, '..'), { recursive: true });
      await writeFile(join(dir, name), content);
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const names = (reporters: Reporter[]) =>
    reporters.map((r) => (r as { name?: string }).name ?? 'list');

  it('builds list, passes reporter objects through and loads modules by path', async () => {
    const custom: Reporter = { onEnd: () => undefined };
    const reporters = await loadReporters(
      ['list', custom, './reporters/factory.mjs', ['./reporters/object.mjs']],
      { rootDir: dir },
    );
    expect(reporters[1]).toBe(custom);
    expect(names(reporters)).toEqual(['list', 'list', 'factory', 'object']);
    expect(typeof reporters[0]?.onTestEnd).toBe('function');
  });

  it('passes options to a factory', async () => {
    const [reporter] = await loadReporters([['./reporters/factory.mjs', { channel: '#qa' }]], {
      rootDir: dir,
    });
    expect(reporter).toMatchObject({ name: 'factory', options: { channel: '#qa' } });
  });

  it('finds packages in node_modules above the config directory (exports, main)', async () => {
    const reporters = await loadReporters(
      [['prism-reporter-slack', { webhook: 'x' }], '@acme/reporter'],
      { rootDir: join(dir, 'app') },
    );
    expect(reporters[0]).toMatchObject({ name: 'slack', options: { webhook: 'x' } });
    expect(names(reporters)).toEqual(['slack', 'acme']);
    expect(resolveFromProject('prism-reporter-slack', join(dir, 'app'))).toBe(
      pathToFileURL(join(dir, 'node_modules/prism-reporter-slack/esm/index.js')).href,
    );
    expect(resolveFromProject('not-installed-anywhere-xyz', join(dir, 'app'))).toBeUndefined();
  });

  it('rejects bare names that are neither built in, scoped nor prism-reporter-*', async () => {
    expect(await usageMessage(() => loadReporters(['json'], { rootDir: dir }))).toBe(
      'Unknown reporter "json". Built-in reporters: list, junit, html. A custom reporter is a path (./reporters/slack.mjs), a scoped package (@acme/prism-reporter) or a package named prism-reporter-*.',
    );
    expect(await usageMessage(() => loadReporters(['jnuit'], { rootDir: dir }))).toMatch(
      /^Unknown reporter "jnuit"\. Did you mean "junit"\?/,
    );
    expect(await usageMessage(() => loadReporters(['constructor'], { rootDir: dir }))).toMatch(
      /^Unknown reporter "constructor"\./,
    );
  });

  it('loads require-only packages through Node resolution and explains what it cannot find', async () => {
    const [cjs] = await loadReporters([['prism-reporter-cjs', { a: 1 }]], { rootDir: dir });
    expect(cjs).toMatchObject({ name: 'cjs', options: { a: 1 } });
    expect(
      await usageMessage(() => loadReporters(['prism-reporter-pattern/slack'], { rootDir: dir })),
    ).toMatch(
      /^The reporter "prism-reporter-pattern\/slack" \(prism-reporter-pattern\/slack\) failed to load: found .*prism-reporter-pattern, but no entry for "\.\/slack" in its package\.json/,
    );
  });

  it('maps junit to @prismtest/reporter-junit and calls junitReporter(options)', async () => {
    // The project's copy wins over prismtest's own dependency.
    const [reporter] = await loadReporters([['junit', { outputFile: 'a.xml' }]], { rootDir: dir });
    expect(reporter).toMatchObject({ name: 'project junit', options: { outputFile: 'a.xml' } });
  });

  it("falls back to prismtest's own dependencies when the project does not have the package", async () => {
    const seen: string[] = [];
    const importModule = (url: string) => {
      seen.push(url);
      return Promise.resolve({ junitReporter: () => ({ name: 'bundled junit' }) });
    };
    const [reporter] = await loadReporters(['junit'], { rootDir: join(tmpdir()), importModule });
    expect(seen).toEqual(['@prismtest/reporter-junit']);
    expect(reporter).toMatchObject({ name: 'bundled junit' });
  });

  it('says which package to install when a known reporter is missing', async () => {
    const importModule = (url: string) =>
      Promise.reject(
        Object.assign(new Error(`Cannot find package '${url}' imported from /x/reporters.js`), {
          code: 'ERR_MODULE_NOT_FOUND',
        }),
      );
    expect(
      await usageMessage(() => loadReporters(['html'], { rootDir: tmpdir(), importModule })),
    ).toBe(
      'The "html" reporter needs the package @prismtest/reporter-html, which is not installed. Install it with: npm install --save-dev @prismtest/reporter-html (or pnpm add -D, yarn add -D).',
    );
    expect(
      await usageMessage(() =>
        loadReporters(['@acme/missing/sub'], { rootDir: tmpdir(), importModule }),
      ),
    ).toBe(
      'The reporter "@acme/missing/sub" needs the package @acme/missing/sub, which is not installed. Install it with: npm install --save-dev @acme/missing (or pnpm add -D, yarn add -D).',
    );
  });

  it('explains broken reporter modules', async () => {
    expect(
      await usageMessage(() => loadReporters(['./reporters/nope.mjs'], { rootDir: dir })),
    ).toBe(
      `The reporter "./reporters/nope.mjs" is a path, but ${join(dir, 'reporters/nope.mjs')} does not exist. Paths in the config are resolved from its directory (${dir}); paths given with --reporter from the current directory.`,
    );
    expect(
      await usageMessage(() => loadReporters(['./reporters/none.mjs'], { rootDir: dir })),
    ).toMatch(
      /^The reporter "\.\/reporters\/none\.mjs" \(\.\/reporters\/none\.mjs\) has no usable default export: it must be a reporter object or a function that returns one/,
    );
    expect(
      await usageMessage(() => loadReporters(['./reporters/throws.mjs'], { rootDir: dir })),
    ).toBe(
      'The reporter "./reporters/throws.mjs" could not be created: token missing. Check its options in the config.',
    );
    expect(
      await usageMessage(() => loadReporters(['./reporters/broken.mjs'], { rootDir: dir })),
    ).toMatch(
      /^The reporter "\.\/reporters\/broken\.mjs" \(\.\/reporters\/broken\.mjs\) failed to load: .*does-not-exist\.mjs/,
    );
  });
});

const attempt = (over: Partial<TestAttemptResult>): TestAttemptResult => ({
  attempt: 0,
  status: 'passed',
  durationMs: 12,
  startTime: 0,
  errors: [],
  workerIndex: 0,
  stdout: [],
  stderr: [],
  ...over,
});

const testCase = (
  title: string,
  outcome: TestCaseResult['outcome'],
  attempts: TestAttemptResult[],
): TestCaseResult => ({
  id: `cart.test.ts#${title}`,
  file: '/repo/tests/cart.test.ts',
  relativeFile: 'cart.test.ts',
  title,
  titlePath: ['cart', title],
  location: { file: '/repo/tests/cart.test.ts', line: 7, column: 3 },
  retries: 1,
  timeoutMs: 30_000,
  outcome,
  attempts,
  durationMs: attempts.reduce((n, a) => n + a.durationMs, 0),
});

describe('listReporter', () => {
  it('prints one line per attempt, failures with expected/received and output, and a summary', async () => {
    let out = '';
    let err = '';
    const reporter = listReporter({
      write: (t) => (out += t),
      writeError: (t) => (err += t),
      colors: false,
    });
    const assertion = {
      name: 'PrismAssertionError',
      message: 'expect(testId="total").toHaveText("Paid") failed',
      expected: "'Paid'",
      actual: "'Pending'",
    };
    const passed = testCase('adds', 'passed', [attempt({})]);
    const failed = testCase('pays', 'failed', [
      attempt({ status: 'failed', durationMs: 5_000, errors: [assertion], stdout: ['paying\n'] }),
      attempt({
        attempt: 1,
        status: 'timedOut',
        durationMs: 30_000,
        errors: [{ name: 'PrismError', message: 'timed out' }],
      }),
    ]);
    const flaky = testCase('loads', 'flaky', [
      attempt({ status: 'failed', errors: [{ name: 'Error', message: 'first try' }] }),
      attempt({ attempt: 1 }),
    ]);
    const skipped = testCase('later', 'skipped', [attempt({ status: 'skipped', durationMs: 0 })]);
    const runError = {
      relativeFile: 'broken.test.ts',
      error: { name: 'SyntaxError', message: 'Unexpected token' },
    };

    await reporter.onBegin?.({
      testDir: '/repo/tests',
      files: ['a', 'b'],
      workers: 2,
      shard: { current: 1, total: 3 },
      startTime: 0,
    });
    for (const t of [passed, failed, flaky, skipped]) {
      for (const a of t.attempts) await reporter.onTestEnd?.(t, a);
    }
    await reporter.onOutput?.({ stream: 'stdout', text: 'loading config\n' });
    await reporter.onOutput?.({ stream: 'stderr', text: 'deprecated\n' });
    await reporter.onOutput?.({ stream: 'stdout', text: 'in a test\n', testId: 'x', attempt: 0 });
    await reporter.onError?.(runError);
    const result: RunResult = {
      status: 'failed',
      tests: [passed, failed, flaky, skipped],
      errors: [runError],
      stats: { total: 4, passed: 1, failed: 1, flaky: 1, skipped: 1 },
      startTime: 0,
      durationMs: 36_100,
      testDir: '/repo/tests',
      files: ['a', 'b'],
      workers: 2,
    };
    await reporter.onEnd?.(result);

    expect(out).toContain('Running 2 test files with 2 workers, shard 1/3\n');
    expect(out).toContain('  ✓ cart.test.ts › cart › adds (12ms)\n');
    expect(out).toContain('  ✘ cart.test.ts › cart › pays (5.0s)\n');
    expect(out).toContain('  ✘ cart.test.ts › cart › pays (retry #1) timed out (30.0s)\n');
    expect(out).toContain('  - cart.test.ts › cart › later\n');
    expect(out).toContain('loading config\n');
    expect(out).not.toContain('in a test');
    expect(err).toBe('deprecated\n');
    expect(out).toContain('  ✘ Error in broken.test.ts\n    SyntaxError: Unexpected token\n');
    expect(out).toContain('  1) cart.test.ts:7:3 › cart › pays\n');
    expect(out).toContain("    Expected: 'Paid'\n    Received: 'Pending'");
    expect(out).toContain('    --- stdout ---\n    paying\n');
    expect(out).toContain('    Retry #1\n    PrismError: timed out\n');
    expect(out).toContain('  2) cart.test.ts:7:3 › cart › loads (flaky: passed on a retry)\n');
    expect(out).toContain(
      '  1 failed, 1 flaky, 1 passed, 1 skipped, 1 error outside tests (36.1s)\n',
    );
    expect(out).not.toContain('\u001b[');
  });

  it('tags tests and run errors with their project, and names the projects at the start', async () => {
    let out = '';
    const reporter = listReporter({ write: (t) => (out += t), colors: false });
    await reporter.onBegin?.({
      testDir: '/repo/tests',
      files: ['a'],
      workers: 2,
      startTime: 0,
      projects: ['chromium', 'pixel'],
    });
    const failed = {
      ...testCase('pays', 'failed', [
        attempt({ status: 'failed', errors: [{ name: 'Error', message: 'boom' }] }),
      ]),
      project: 'pixel',
    };
    await reporter.onTestEnd?.(failed, failed.attempts[0] ?? attempt({}));
    await reporter.onError?.({
      project: 'pixel',
      relativeFile: 'broken.test.ts',
      error: { name: 'SyntaxError', message: 'Unexpected token' },
    });
    await reporter.onError?.({ project: 'chromium', error: { name: 'Error', message: 'crash' } });
    await reporter.onEnd?.({
      status: 'failed',
      tests: [failed],
      errors: [],
      stats: { total: 1, passed: 0, failed: 1, flaky: 0, skipped: 0 },
      startTime: 0,
      durationMs: 5,
      testDir: '/repo/tests',
      files: ['a'],
      workers: 2,
      projects: ['chromium', 'pixel'],
    });
    expect(out).toContain('Running 1 test file in 2 projects (chromium, pixel) with 2 workers\n');
    expect(out).toContain('  ✘ [pixel] cart.test.ts › cart › pays (12ms)\n');
    expect(out).toContain('  ✘ Error in [pixel] broken.test.ts\n');
    expect(out).toContain('  ✘ Error outside any test [chromium]\n');
    expect(out).toContain('  1) [pixel] cart.test.ts:7:3 › cart › pays\n');
  });

  it('colours only when asked', async () => {
    let out = '';
    const reporter = listReporter({ write: (t) => (out += t), colors: true });
    await reporter.onTestEnd?.(testCase('adds', 'passed', [attempt({})]), attempt({}));
    expect(out).toContain('\u001b[32m✓\u001b[39m');
  });

  it('says so when no test ran', async () => {
    let out = '';
    const reporter = listReporter({ write: (t) => (out += t), colors: false });
    await reporter.onEnd?.({
      status: 'passed',
      tests: [],
      errors: [],
      stats: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 },
      startTime: 0,
      durationMs: 5,
      testDir: '/repo',
      files: [],
      workers: 1,
    });
    expect(out).toBe('\n  0 passed (5ms)\n');
  });
});
