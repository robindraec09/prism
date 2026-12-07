import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseTestArgs } from './args.js';
import {
  defineConfig,
  findConfigFile,
  loadConfig,
  mergeRunConfig,
  validateConfig,
  type PrismConfig,
} from './config.js';
import { isCliError } from './errors.js';

async function configError(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isCliError(error) && error.kind === 'config') return error.message;
    throw error;
  }
  throw new Error('expected a config error');
}

function syncConfigError(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (isCliError(error) && error.kind === 'config') return error.message;
    throw error;
  }
  throw new Error('expected a config error');
}

describe('defineConfig', () => {
  it('returns its argument', () => {
    const config: PrismConfig = { workers: 2 };
    expect(defineConfig(config)).toBe(config);
  });
});

describe('findConfigFile', () => {
  it('finds the one config file and rejects two', () => {
    const files = new Set([join('/p', 'prism.config.mjs')]);
    expect(findConfigFile('/p', (f) => files.has(f))).toBe(join('/p', 'prism.config.mjs'));
    expect(findConfigFile('/p', () => false)).toBeUndefined();
    files.add(join('/p', 'prism.config.ts'));
    expect(syncConfigError(() => findConfigFile('/p', (f) => files.has(f)))).toBe(
      'Found more than one config file in /p: prism.config.ts, prism.config.mjs. Keep one, or choose one with --config.',
    );
  });
});

describe('loadConfig', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-config-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function project(name: string, files: Record<string, string>): Promise<string> {
    const root = join(dir, name);
    await mkdir(root, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      await writeFile(join(root, file), content);
    }
    return root;
  }

  it('is an empty config rooted at cwd when there is no file', async () => {
    const root = await project('none', {});
    expect(await loadConfig({ cwd: root })).toEqual({ rootDir: root, config: {} });
  });

  it('loads ESM, CommonJS and TypeScript config files', async () => {
    const esm = await project('esm', {
      'prism.config.mjs': 'export default { workers: 3, reporters: ["list", ["junit", {}]] };',
    });
    expect(await loadConfig({ cwd: esm })).toEqual({
      file: join(esm, 'prism.config.mjs'),
      rootDir: esm,
      config: { workers: 3, reporters: ['list', ['junit', {}]] },
    });
    const cjs = await project('cjs', { 'prism.config.cjs': 'module.exports = { retries: 2 };' });
    expect((await loadConfig({ cwd: cjs })).config).toEqual({ retries: 2 });
    const ts = await project('ts', {
      'prism.config.ts': 'const workers: number = 5;\nexport default { workers };',
    });
    expect((await loadConfig({ cwd: ts, typeStripping: true })).config).toEqual({ workers: 5 });
  });

  it('loads --config relative to cwd, and roots paths at its directory', async () => {
    const root = await project('nested', {});
    await mkdir(join(root, 'e2e'));
    await writeFile(join(root, 'e2e', 'custom.mjs'), 'export default { testDir: "specs" };');
    const loaded = await loadConfig({ cwd: root, configPath: 'e2e/custom.mjs' });
    expect(loaded.rootDir).toBe(join(root, 'e2e'));
    expect(mergeRunConfig(loaded, parseTestArgs([])).testDir).toBe(join(root, 'e2e', 'specs'));
  });

  it('explains a missing --config file', async () => {
    const root = await project('missing', {});
    expect(await configError(loadConfig({ cwd: root, configPath: 'nope.mjs' }))).toBe(
      `The config file ${join(root, 'nope.mjs')} (from --config nope.mjs) does not exist. Check the path; it is relative to ${root}.`,
    );
  });

  it('says how to load a TypeScript config on a Node.js without type stripping', async () => {
    const root = await project('old-node', { 'prism.config.ts': 'export default {};' });
    const message = await configError(loadConfig({ cwd: root, typeStripping: false }));
    expect(message).toContain('does not strip TypeScript types by default');
    expect(message).toContain('NODE_OPTIONS=--experimental-strip-types');
    expect(message).toContain('rename it to prism.config.mjs');
  });

  it('reports a config file that throws or does not parse', async () => {
    const root = await project('throws', {
      'prism.config.mjs': 'throw new Error("API_TOKEN is not set");',
    });
    const message = await configError(loadConfig({ cwd: root }));
    expect(message).toContain(`Could not load the config file ${join(root, 'prism.config.mjs')}.`);
    expect(message).toContain('Error: API_TOKEN is not set');
    const syntax = await project('syntax', { 'prism.config.js': 'export default {' });
    expect(await configError(loadConfig({ cwd: syntax }))).toContain('SyntaxError');
  });

  it('validates the default export', async () => {
    const root = await project('typo', { 'prism.config.mjs': 'export default { worker: 4 };' });
    expect(await configError(loadConfig({ cwd: root }))).toContain(
      'prism.config.mjs: unknown option "worker". Did you mean "workers"? Known options: testDir,',
    );
  });
});

describe('validateConfig', () => {
  it.each([
    [undefined, 'f: no default export. Export the config: export default defineConfig({ ... }).'],
    [[], 'f: the default export must be an object, but it is an array.'],
    [{ workers: '4' }, 'f: option "workers" must be a number, but got "4".'],
    [{ testMatch: [1] }, 'f: option "testMatch" must be a glob or an array of globs, but got an array.'],
    [{ forbidOnly: 'yes' }, 'option "forbidOnly" must be true or false'],
    [{ shard: '1/2' }, 'option "shard" must be an object like { current: 1, total: 4 }'],
    [{ secrets: 'token' }, 'option "secrets" must be an array of strings'],
    [{ reporters: 'list' }, 'option "reporters" must be an array, but got "list".'],
    [{ reporters: ['xml'] }, 'reporters[0] is "xml", which is not a built-in reporter (list, junit, html).'],
    [{ reporters: [['junit', 'out.xml']] }, 'reporters[0] must be [name] or [name, options object]'],
    [{ reporters: [[42]] }, 'reporters[0] must start with a reporter name (list, junit, html), but got number 42.'],
    [{ reporters: [7] }, 'reporters[0] must be a reporter name, [name, options] or a reporter object, but got number 7.'],
    [{ signal: new AbortController().signal }, 'unknown option "signal"'],
  ])('rejects %o', (value, message) => {
    expect(syncConfigError(() => validateConfig(value, 'f'))).toContain(message);
  });

  it('accepts every runner option and reporter objects', () => {
    const config = {
      testDir: 'tests',
      testMatch: '**/*.e2e.ts',
      testIgnore: ['skip/**'],
      fileFilter: ['cart'],
      workers: 2,
      retries: 1,
      timeoutMs: 1000,
      actionTimeoutMs: 100,
      expectTimeoutMs: 100,
      forbidOnly: true,
      shard: { current: 1, total: 2 },
      reporters: ['list', ['junit'], ['html', { open: false }], { onEnd: () => undefined }],
      secrets: ['s3cret'],
      execArgv: ['--max-old-space-size=4096'],
      workerWatchdogMs: 0,
    };
    expect(validateConfig(config, 'f')).toBe(config);
  });
});

describe('mergeRunConfig', () => {
  const loaded = {
    rootDir: '/repo',
    config: {
      testDir: 'tests',
      workers: 4,
      retries: 2,
      timeoutMs: 10_000,
      forbidOnly: false,
      fileFilter: ['from-config'],
      shard: { current: 1, total: 2 },
      secrets: ['token-1234'],
      reporters: ['junit'],
    } satisfies PrismConfig,
  };

  it('keeps the config when no flag is given, without reporters', () => {
    expect(mergeRunConfig(loaded, parseTestArgs([]))).toEqual({
      testDir: resolve('/repo', 'tests'),
      workers: 4,
      retries: 2,
      timeoutMs: 10_000,
      forbidOnly: false,
      fileFilter: ['from-config'],
      shard: { current: 1, total: 2 },
      secrets: ['token-1234'],
    });
  });

  it('lets every flag win over the config', () => {
    expect(
      mergeRunConfig(
        loaded,
        parseTestArgs([
          '--workers=1',
          '--retries=0',
          '--timeout=500',
          '--shard=2/3',
          '--forbid-only',
          'cart',
        ]),
      ),
    ).toEqual({
      testDir: resolve('/repo', 'tests'),
      workers: 1,
      retries: 0,
      timeoutMs: 500,
      forbidOnly: true,
      fileFilter: ['cart'],
      shard: { current: 2, total: 3 },
      secrets: ['token-1234'],
    });
  });

  it('defaults testDir to the root and keeps an absolute one', () => {
    expect(mergeRunConfig({ rootDir: '/repo', config: {} }, parseTestArgs([])).testDir).toBe(
      resolve('/repo'),
    );
    const abs = join(tmpdir(), 'abs-tests');
    expect(
      mergeRunConfig({ rootDir: '/repo', config: { testDir: abs } }, parseTestArgs([])).testDir,
    ).toBe(abs);
  });
});
