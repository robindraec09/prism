import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Reporter, RunResult } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isCliError } from './errors.js';
import { HTML_REPORTER_PACKAGE, createReporters } from './reporters.js';

const EMPTY_RESULT: RunResult = {
  status: 'passed',
  tests: [],
  errors: [],
  stats: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 },
  startTime: 0,
  durationMs: 5,
  testDir: '/repo',
  files: [],
  workers: 1,
};

async function configError(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isCliError(error) && error.kind === 'config') return error.message;
    throw error;
  }
  throw new Error('expected a config error');
}

describe('createReporters', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-reporters-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('defaults to the list reporter, writing to the given stream', async () => {
    const out: string[] = [];
    const [list, ...rest] = await createReporters(undefined, {
      rootDir: dir,
      stdout: { write: (t) => out.push(t) },
      env: {},
    });
    expect(rest).toEqual([]);
    await list?.onEnd?.(EMPTY_RESULT);
    expect(out.join('')).toContain('no tests ran');
  });

  it('writes JUnit to <root>/test-results/junit.xml by default, and resolves outputFile from the root', async () => {
    const [byDefault, custom] = await createReporters(
      ['junit', ['junit', { outputFile: 'reports/j.xml', suiteName: 'e2e' }]],
      { rootDir: dir },
    );
    await byDefault?.onEnd?.(EMPTY_RESULT);
    await custom?.onEnd?.(EMPTY_RESULT);
    expect(existsSync(join(dir, 'test-results', 'junit.xml'))).toBe(true);
    expect(readFileSync(join(dir, 'reports', 'j.xml'), 'utf8')).toContain('name="e2e"');
  });

  it('passes reporter objects through', async () => {
    const mine: Reporter = { onEnd: () => undefined };
    expect(await createReporters([mine], { rootDir: dir })).toEqual([mine]);
  });

  it('loads the html reporter only when named, with paths resolved', async () => {
    const loaded: string[] = [];
    const made: Record<string, unknown>[] = [];
    const reporter: Reporter = { onEnd: () => undefined };
    const importModule = async (specifier: string) => {
      loaded.push(specifier);
      return {
        htmlReporter: (options: Record<string, unknown>) => {
          made.push(options);
          return reporter;
        },
      };
    };
    expect(await createReporters(['list'], { rootDir: dir, importModule })).toHaveLength(1);
    expect(loaded).toEqual([]);
    const [html] = await createReporters([['html', { outputDir: 'report', open: 'never' }]], {
      rootDir: dir,
      importModule,
    });
    expect(html).toBe(reporter);
    expect(loaded).toEqual([HTML_REPORTER_PACKAGE]);
    expect(made).toEqual([{ outputDir: join(dir, 'report'), open: 'never' }]);
  });

  it('accepts a default export factory for html', async () => {
    const reporter: Reporter = {};
    const [html] = await createReporters(['html'], {
      rootDir: dir,
      importModule: async () => ({ default: () => reporter }),
    });
    expect(html).toBe(reporter);
  });

  it('explains a missing or wrong html reporter package', async () => {
    const notFound = Object.assign(new Error(`Cannot find package '${HTML_REPORTER_PACKAGE}'`), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
    expect(
      await configError(
        createReporters(['html'], {
          rootDir: dir,
          importModule: () => Promise.reject(notFound),
        }),
      ),
    ).toBe(
      `The html reporter needs ${HTML_REPORTER_PACKAGE}, which is not installed. Install it (npm install --save-dev ${HTML_REPORTER_PACKAGE}), or use other reporters, for example --reporter list,junit.`,
    );
    expect(
      await configError(
        createReporters(['html'], {
          rootDir: dir,
          importModule: () => Promise.reject(new Error('boom')),
        }),
      ),
    ).toBe(`Could not load ${HTML_REPORTER_PACKAGE}: boom`);
    expect(
      await configError(
        createReporters(['html'], { rootDir: dir, importModule: async () => ({ other: 1 }) }),
      ),
    ).toContain('does not export an htmlReporter(options) function');
  });

});
