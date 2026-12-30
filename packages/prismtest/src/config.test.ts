import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { defineConfig, loadConfig, toRunConfig, validateConfig } from './config.js';
import { UsageError } from './errors.js';

function usageMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return (error as Error).message;
  }
  throw new Error('expected a UsageError');
}

async function asyncUsageMessage(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return (error as Error).message;
  }
  throw new Error('expected a UsageError');
}

describe('defineConfig', () => {
  it('returns the config unchanged', () => {
    const config = { testDir: 'tests', workers: 2 };
    expect(defineConfig(config)).toBe(config);
  });
});

describe('validateConfig', () => {
  it('accepts every option', () => {
    const config = {
      testDir: 'tests',
      testMatch: ['**/*.test.ts'],
      testIgnore: 'skip/**',
      workers: 2,
      timeoutMs: 0,
      actionTimeoutMs: 5_000,
      expectTimeoutMs: 5_000,
      forbidOnly: true,
      grep: /@smoke/,
      shard: { current: 1, total: 2 },
      reporters: [
        'list',
        ['junit', { outputFile: 'out.xml' }],
        ['html'],
        { onEnd: () => undefined },
      ],
      secrets: ['tok3n', undefined],
      execArgv: ['--max-old-space-size=4096'],
      workerWatchdogMs: 10_000,
      maxCookiePairs: 50_000,
      use: {
        platform: 'web',
        headless: true,
        baseUrl: 'http://localhost:3000',
        timeoutMs: 20_000,
        viewport: { width: 390, height: 844 },
        executablePath: undefined,
      },
      projects: [
        { name: 'chromium', use: { platform: 'web', headless: false } },
        { name: 'api', testMatch: ['api/**'], use: { api: { baseUrl: 'http://localhost:3000' } } },
      ],
      // A value left undefined (for example from an unset environment variable) is ignored.
      retries: undefined,
    };
    expect(validateConfig(config, 'prism.config.ts')).toBe(config);
  });

  it('rejects an unknown key and suggests the closest one', () => {
    expect(usageMessage(() => validateConfig({ retry: 2 }, 'prism.config.ts'))).toMatch(
      /^Unknown option "retry" in prism\.config\.ts\. Did you mean "retries"\? Known options: testDir, testMatch, /,
    );
    for (const key of ['constructor', 'toString', '__proto__x', 'hasOwnProperty']) {
      expect(usageMessage(() => validateConfig({ [key]: 1 }, 'x.mjs'))).toMatch(
        new RegExp(`^Unknown option "${key}" in x\\.mjs\\.`),
      );
    }
    expect(usageMessage(() => validateConfig({ banana: 1 }, 'x.mjs'))).toMatch(
      /^Unknown option "banana" in x\.mjs\. Known options: /,
    );
  });

  it.each([
    [
      { workers: 0 },
      'Invalid prism.config.ts: "workers" must be a whole number >= 1, but got 0. For example: workers: 4.',
    ],
    [{ retries: '2' }, '"retries" must be a whole number >= 0, but got "2".'],
    [{ timeoutMs: -1 }, '"timeoutMs" must be a number of milliseconds >= 0, but got -1.'],
    [{ testDir: '' }, '"testDir" must be a non-empty string, but got "".'],
    [
      { testMatch: ['ok', 3] },
      '"testMatch" must be a glob or an array of globs, but got an array.',
    ],
    [{ forbidOnly: 'yes' }, '"forbidOnly" must be true or false, but got "yes".'],
    [{ grep: '(' }, '"grep" is not a valid regular expression:'],
    [
      { shard: { current: 3, total: 2 } },
      '"shard" must be { current, total } with 1 <= current <= total, but got an object.',
    ],
    [{ reporters: 'list' }, '"reporters" must be an array, but got "list".'],
    [
      { reporters: [['junit', {}, 'extra']] },
      '"reporters[0]" must be a reporter, but got an array.',
    ],
    [{ reporters: [42] }, '"reporters[0]" must be a reporter, but got 42.'],
    [
      { reporters: [{ onEnd: 'nope' }] },
      '"reporters[0].onEnd" must be a function, but got "nope".',
    ],
    [{ secrets: [1] }, '"secrets" must be an array of strings, but got an array.'],
    [
      { maxCookiePairs: 0 },
      '"maxCookiePairs" must be a whole number >= 1, but got 0. For example: maxCookiePairs: 50_000.',
    ],
    [{ maxCookiePairs: 1.5 }, '"maxCookiePairs" must be a whole number >= 1, but got 1.5.'],
    [{ execArgv: '--inspect' }, '"execArgv" must be an array of strings, but got "--inspect".'],
    [
      { use: { headless: 'yes' } },
      'Invalid prism.config.ts: use.headless must be true or false, but got "yes". For example: headless: true.',
    ],
    [{ use: 'web' }, `Invalid prism.config.ts: use must be an object, but got "web".`],
    [{ use: { platform: 1 } }, 'use.platform must be a non-empty string, but got 1.'],
    [
      { use: { baseUrl: '/app' } },
      'use.baseUrl must be an absolute http:, https: or file: URL, but got "/app".',
    ],
    [{ use: { signal: 1 } }, 'use.signal cannot be set in the config.'],
    [
      { use: { app: { id: 'x', actvity: '.Main' } } },
      'Invalid prism.config.ts: use.app.actvity is not a key of app. Did you mean "activity"? Keys of app: id, activity, args, env, and the ones the driver adds.',
    ],
    [{ use: { launchHook: () => 1 } }, 'use.launchHook must be plain data'],
    [
      { use: { api: { baseURL: 'http://x' } } },
      'Invalid prism.config.ts: use.api.baseURL is not an option of the api fixture.',
    ],
    [{ use: { api: { timeoutMs: '5s' } } }, 'use.api.timeoutMs must be a finite number'],
    [{ use: { api: 'http://x' } }, 'use.api must be an object'],
    [
      { projects: [] },
      `Invalid prism.config.ts: "projects" must be a non-empty array of projects, but got an array. For example: projects: [{ name: 'chromium', use: { platform: 'web' } }].`,
    ],
    [{ projects: [{ name: '' }] }, '"projects[0].name" must be a non-empty string, but got "".'],
    [{ projects: ['chromium'] }, '"projects[0]" must be an object { name, use?, testMatch? }'],
    [
      { projects: [{ name: 'a' }, { name: 'a' }] },
      'Invalid prism.config.ts: two projects are named "a". Project names must be unique',
    ],
    [
      { projects: [{ name: 'a', uses: {} }] },
      'Invalid prism.config.ts: "projects[0]" has the unknown key "uses". Did you mean "use"? A project has name, use, testMatch.',
    ],
    [
      { projects: [{ name: 'phone', use: { headless: 'yes' } }] },
      'Invalid prism.config.ts: projects["phone"].use.headless must be true or false, but got "yes".',
    ],
    [
      { projects: [{ name: 'api', use: { api: { baseURL: 'http://x' } } }] },
      'projects["api"].use.api.baseURL is not an option of the api fixture.',
    ],
    [
      { projects: [{ name: 'web', testMatch: 3 }] },
      '"projects["web"].testMatch" must be a glob or an array of globs, but got 3.',
    ],
  ] as const)('rejects %j', (config, message) => {
    expect(usageMessage(() => validateConfig(config, 'prism.config.ts'))).toContain(message);
  });

  it('rejects a default export that is not an object', () => {
    expect(usageMessage(() => validateConfig(() => ({}), 'prism.config.ts'))).toBe(
      "prism.config.ts must export a config object as its default export, but it exports () => ({}). Use: export default defineConfig({ testDir: 'tests' });",
    );
  });
});

describe('toRunConfig', () => {
  it('resolves testDir from the config directory, drops empty secrets and leaves reporters out', () => {
    expect(
      toRunConfig(
        {
          testDir: 'tests',
          secrets: [undefined, '', 'tok3n'],
          reporters: ['list'],
          retries: 1,
          maxCookiePairs: 50_000,
          use: { platform: 'web' },
        },
        resolve('/repo', 'app'),
      ),
    ).toEqual({
      testDir: resolve('/repo', 'app', 'tests'),
      secrets: ['tok3n'],
      retries: 1,
      maxCookiePairs: 50_000,
      use: { platform: 'web' },
    });
    // resolve(), as the code uses: on Windows '/repo' becomes 'C:\repo'.
    expect(toRunConfig({}, '/repo')).toEqual({ testDir: resolve('/repo') });
  });
});

describe('loadConfig', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-config-'));
    const files: Record<string, string> = {
      'mjs/prism.config.mjs': 'export default { testDir: "e2e", retries: 2 };\n',
      'ts/prism.config.ts':
        'const workers: number = 3;\nexport default { workers, grep: /@smoke/ } satisfies Record<string, unknown>;\n',
      'two/prism.config.ts': 'export default {};\n',
      'two/prism.config.js': 'export default {};\n',
      'none/.keep': '',
      'nodefault/prism.config.mjs': 'export const config = {};\n',
      'throws/prism.config.mjs': 'throw new Error("API_URL is not set");\n',
      'unknown/prism.config.mjs': 'export default { worker: 2 };\n',
      'custom/ci.config.mjs': 'export default { workers: 1 };\n',
    };
    for (const [name, content] of Object.entries(files)) {
      await mkdir(join(dir, name, '..'), { recursive: true });
      await writeFile(join(dir, name), content);
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads prism.config.mjs from the directory and roots relative paths there', async () => {
    const loaded = await loadConfig({ cwd: join(dir, 'mjs') });
    expect(loaded).toEqual({
      config: { testDir: 'e2e', retries: 2 },
      file: join(dir, 'mjs', 'prism.config.mjs'),
      rootDir: join(dir, 'mjs'),
    });
  });

  it('loads prism.config.ts with Node type stripping', async () => {
    const loaded = await loadConfig({ cwd: join(dir, 'ts') });
    expect(loaded.config).toEqual({ workers: 3, grep: /@smoke/ });
  });

  it('works without a config file', async () => {
    expect(await loadConfig({ cwd: join(dir, 'none') })).toEqual({
      config: {},
      rootDir: join(dir, 'none'),
    });
  });

  it('loads --config from the working directory and roots it at the file', async () => {
    const loaded = await loadConfig({ cwd: dir, explicit: 'custom/ci.config.mjs' });
    expect(loaded.config).toEqual({ workers: 1 });
    expect(loaded.rootDir).toBe(join(dir, 'custom'));
  });

  it('explains every way loading can fail', async () => {
    expect(await asyncUsageMessage(() => loadConfig({ cwd: dir, explicit: 'missing.ts' }))).toBe(
      `Config file ${join(dir, 'missing.ts')} not found. Check the --config path (relative paths start at ${dir}).`,
    );
    expect(await asyncUsageMessage(() => loadConfig({ cwd: join(dir, 'two') }))).toBe(
      `Found prism.config.ts and prism.config.js in ${join(dir, 'two')}; keep one, or pick one with --config prism.config.ts.`,
    );
    expect(await asyncUsageMessage(() => loadConfig({ cwd: join(dir, 'nodefault') }))).toBe(
      "prism.config.mjs has no default export. Use: export default defineConfig({ testDir: 'tests' });",
    );
    expect(await asyncUsageMessage(() => loadConfig({ cwd: join(dir, 'throws') }))).toBe(
      `Could not load the config file ${join(dir, 'throws', 'prism.config.mjs')}: API_URL is not set`,
    );
    expect(await asyncUsageMessage(() => loadConfig({ cwd: join(dir, 'unknown') }))).toContain(
      'Unknown option "worker" in prism.config.mjs. Did you mean "workers"?',
    );
  });

  it('says how to load a TypeScript config on Node versions without type stripping', async () => {
    const importModule = () =>
      Promise.reject(
        Object.assign(new TypeError('Unknown file extension ".ts"'), {
          code: 'ERR_UNKNOWN_FILE_EXTENSION',
        }),
      );
    expect(
      await asyncUsageMessage(() =>
        loadConfig({ cwd: join(dir, 'ts'), importModule, nodeVersion: '22.12.0' }),
      ),
    ).toBe(
      `Could not load ${join(dir, 'ts', 'prism.config.ts')}: Node.js 22.12.0 does not strip TypeScript types by default (Node 22.18 and later do). Run with NODE_OPTIONS=--experimental-strip-types, upgrade Node.js, or rename the config to prism.config.mjs.`,
    );
  });
});
