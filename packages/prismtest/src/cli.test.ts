import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { RunConfig, RunResult } from '@prismtest/core';
import { findChromium, SHUTDOWN_WARNING_CODE } from '@prismtest/web';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EXIT_USAGE, main, toFileFilters, type CliIO } from './cli.js';
import type { DoctorEnv } from './doctor.js';
import { packageInfo } from './package-info.js';

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), content);
  }
}

const passed: RunResult = {
  status: 'passed',
  tests: [],
  errors: [],
  stats: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 },
  startTime: 0,
  durationMs: 1,
  testDir: '/',
  files: [],
  workers: 1,
};

describe('main (in process)', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-cli-'));
    await writeFiles(dir, {
      'project/prism.config.mjs': `export default {
  testDir: 'tests',
  workers: 4,
  retries: 1,
  grep: /@slow/,
  secrets: [undefined, 'tok3n-xyz'],
  reporters: [['./silent-reporter.mjs', { label: 'from config' }]],
};
`,
      'project/silent-reporter.mjs':
        'export default (options) => ({ label: options?.label ?? "none" });\n',
      'project/tests/unit/a.test.mjs': '',
      'broken/prism.config.mjs': 'export default { wrokers: 2 };\n',
      'projects/prism.config.mjs': `export default {
  projects: [{ name: 'chromium', use: { headless: true } }, { name: 'firefox' }],
};
`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function io(cwd: string, over: Partial<CliIO> = {}) {
    const out = { stdout: '', stderr: '', configs: [] as RunConfig[] };
    const value: CliIO = {
      cwd,
      env: {},
      stdout: (t) => void (out.stdout += t),
      stderr: (t) => void (out.stderr += t),
      runTests: (config) => {
        out.configs.push(config);
        return Promise.resolve(passed);
      },
      ...over,
    };
    return { io: value, out };
  }

  it('merges the config file and the command line, the command line winning', async () => {
    const { io: cli, out } = io(join(dir, 'project'));
    const code = await main(
      [
        'test',
        'tests/unit',
        'cart',
        '--workers',
        '2',
        '--grep',
        '@fast',
        '--shard',
        '1/2',
        '--forbid-only',
      ],
      cli,
    );
    expect(code).toBe(0);
    const [config] = out.configs;
    const { reporters, ...rest } = config ?? {};
    expect(rest).toEqual({
      testDir: join(dir, 'project', 'tests'),
      workers: 2,
      retries: 1,
      grep: '@fast',
      shard: { current: 1, total: 2 },
      forbidOnly: true,
      secrets: ['tok3n-xyz'],
      fileFilters: [`${join(dir, 'project', 'tests', 'unit')}${sep}`, 'cart'],
    });
    expect(reporters).toEqual([{ label: 'from config' }]);
  });

  it('replaces the config reporters with --reporter, keeping options for the same name', async () => {
    const { io: cli, out } = io(join(dir, 'project'));
    await main(['test', '--reporter', './silent-reporter.mjs,list'], cli);
    const reporters = out.configs[0]?.reporters ?? [];
    expect(reporters[0]).toEqual({ label: 'from config' });
    expect(typeof reporters[1]?.onTestEnd).toBe('function');
  });

  it('resolves --reporter paths from the working directory, config paths from the config', async () => {
    const { io: cli, out } = io(dir);
    await main(
      [
        'test',
        '--config',
        'project/prism.config.mjs',
        '--reporter',
        './project/silent-reporter.mjs',
      ],
      cli,
    );
    // Not the config's entry ('./silent-reporter.mjs', from project/), so no config options.
    expect(out.configs[0]?.reporters).toEqual([{ label: 'none' }]);
    expect(out.configs[0]?.testDir).toBe(join(dir, 'project', 'tests'));

    const fromConfig = io(dir);
    await main(['test', '--config', 'project/prism.config.mjs'], fromConfig.io);
    expect(fromConfig.out.configs[0]?.reporters).toEqual([{ label: 'from config' }]);
  });

  it('passes repeated --project names to runTests as projectFilter, with the config projects', async () => {
    const { io: cli, out } = io(join(dir, 'projects'));
    expect(await main(['test', '--project', 'firefox', '-p', 'chromium'], cli)).toBe(0);
    expect(out.configs[0]?.projectFilter).toEqual(['firefox', 'chromium']);
    expect(out.configs[0]?.projects).toEqual([
      { name: 'chromium', use: { headless: true } },
      { name: 'firefox' },
    ]);
  });

  it('exits 2 for an unknown --project, with the closest name, before running anything', async () => {
    const { io: cli, out } = io(join(dir, 'projects'));
    expect(await main(['test', '--project', 'chromuim'], cli)).toBe(EXIT_USAGE);
    expect(out.stderr).toBe(
      'prism: --project "chromuim" is not a project in prism.config.mjs. Did you mean "chromium"? Projects: chromium, firefox.\n',
    );
    expect(out.configs).toEqual([]);
    const none = io(join(dir, 'project'));
    expect(await main(['test', '--project', 'chromium'], none.io)).toBe(EXIT_USAGE);
    expect(none.out.stderr).toBe(
      "prism: --project chromium needs projects in the config, but prism.config.mjs defines none. Add for example projects: [{ name: 'chromium', use: { platform: 'web' } }].\n",
    );
    const noConfig = io(join(dir, 'broken', '..'));
    expect(await main(['test', '--project', 'chromium'], noConfig.io)).toBe(EXIT_USAGE);
    expect(noConfig.out.stderr).toContain('but no config file was found.');
  });

  it('exits 1 when the run fails', async () => {
    const { io: cli } = io(join(dir, 'project'), {
      runTests: () => Promise.resolve({ ...passed, status: 'failed' }),
    });
    expect(await main(['test'], cli)).toBe(1);
  });

  it('prints usage and config errors without a stack trace and exits 2', async () => {
    const { io: cli, out } = io(join(dir, 'broken'));
    expect(await main(['test'], cli)).toBe(EXIT_USAGE);
    expect(out.stderr).toBe(
      `prism: Unknown option "wrokers" in prism.config.mjs. Did you mean "workers"? Known options: ${out.stderr.split('Known options: ')[1] ?? ''}`,
    );
    expect(out.stderr).not.toContain('    at ');
    expect(out.configs).toEqual([]);
  });

  it('adds the stack trace with --debug or PRISM_DEBUG=1', async () => {
    const debug = io(join(dir, 'broken'));
    await main(['test', '--debug'], debug.io);
    expect(debug.out.stderr).toMatch(/\n {4}at /);
    const env = io(join(dir, 'broken'), { env: { PRISM_DEBUG: '1' } });
    await main(['test'], env.io);
    expect(env.out.stderr).toMatch(/\n {4}at /);
  });

  it('reports invalid runTests options as usage errors and unexpected errors with a hint', async () => {
    const { PrismError } = await import('@prismtest/core');
    const invalid = io(join(dir, 'project'), {
      runTests: () =>
        Promise.reject(
          new PrismError({ code: 'invalid-request', message: 'Cannot read the test directory' }),
        ),
    });
    expect(await main(['test'], invalid.io)).toBe(EXIT_USAGE);
    expect(invalid.out.stderr).toBe('prism: Cannot read the test directory\n');

    const crash = io(join(dir, 'project'), {
      runTests: () => Promise.reject(new TypeError('x is undefined')),
    });
    expect(await main(['test'], crash.io)).toBe(1);
    expect(crash.out.stderr).toBe(
      'prism: unexpected error: x is undefined\nRun again with --debug to see the stack trace, and report it if it looks like a bug in Prism.\n',
    );
  });

  it('prints help and the version', async () => {
    const help = io(dir);
    expect(await main([], help.io)).toBe(0);
    expect(help.out.stdout).toMatch(/^Usage: prism <command> \[options\]/);
    const testHelp = io(dir);
    await main(['test', '--help'], testHelp.io);
    expect(testHelp.out.stdout).toContain('--shard <i>/<n>');
    const version = io(dir);
    await main(['--version'], version.io);
    expect(version.out.stdout).toBe(`${packageInfo().version}\n`);
  });

  it('runs doctor on the injected machine and exits by required groups', async () => {
    const machine = (nodeVersion: string): Promise<DoctorEnv> =>
      Promise.resolve({
        platform: 'linux',
        env: {},
        nodeVersion,
        nodeRange: '>=22.12.0',
        run: () => Promise.resolve({ code: null, stdout: '', stderr: '', error: 'not found' }),
        isDirectory: () => false,
        isExecutable: () => false,
        findChromium: () => ({ path: '/usr/bin/chromium', source: 'system' }),
        androidSdk: () => undefined,
        adbPath: () => 'adb',
        parseDevices: () => [],
        arch: 'x64',
        emulatorPath: () => undefined,
        systemImages: () => [],
        hostAbis: () => ['x86_64', 'x86'],
        parseAccelCheck: () => ({ usable: false, message: '' }),
        canReadWrite: () => false,
      });
    const fine = io(dir, { doctorEnv: () => machine('22.12.0') });
    expect(await main(['doctor'], fine.io)).toBe(0);
    expect(fine.out.stdout).toMatch(
      /^prism doctor: prismtest \S+, Node\.js 22\.12\.0 on linux\n\nNode\.js\n {2}ok/,
    );
    const strict = io(dir, { doctorEnv: () => machine('22.12.0') });
    expect(await main(['doctor', '--require', 'android'], strict.io)).toBe(1);
    const ios = io(dir, { doctorEnv: () => machine('22.12.0') });
    expect(await main(['doctor', '--require', 'ios'], ios.io)).toBe(1);
    expect(ios.out.stdout).toContain('iOS testing needs macOS, but this machine runs linux');
    const old = io(dir, { doctorEnv: () => machine('20.0.0') });
    expect(await main(['doctor'], old.io)).toBe(1);
  });
});

describe('toFileFilters', () => {
  it('makes existing paths absolute (directories with a trailing separator) and keeps the rest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-filters-'));
    try {
      await writeFiles(dir, { 'tests/unit/a.test.mjs': '' });
      expect(toFileFilters(['tests/unit', 'tests/unit/a.test.mjs', 'cart'], dir)).toEqual([
        `${join(dir, 'tests', 'unit')}${sep}`,
        join(dir, 'tests', 'unit', 'a.test.mjs'),
        'cart',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// End to end: the real `prism` binary (its source, src/bin.ts, which dist/bin.js is built from)
// on a tiny project, with real worker processes. A small resolve hook maps the workspace
// packages to their sources, as an installed prismtest would map them to dist/. Node runs the
// sources with its own type stripping; a load hook compiles the few that use syntax stripping
// cannot remove (see TRANSPILE), as `pnpm build` would, so no Node transform flag is needed
// (--experimental-transform-types is gone in Node 26).
const BIN = fileURLToPath(new URL('./bin.ts', import.meta.url));
const SOURCES: Record<string, string> = {
  prismtest: new URL('./index.ts', import.meta.url).href,
  'prismtest/api': new URL('./api.ts', import.meta.url).href,
  '@prismtest/core': new URL('../../core/src/index.ts', import.meta.url).href,
  '@prismtest/api': new URL('../../api/src/index.ts', import.meta.url).href,
  '@prismtest/reporter-junit': new URL('../../reporter-junit/src/index.ts', import.meta.url).href,
  // Without this entry `--reporter html` resolves to reporter-html's dist/, which exists only
  // after `pnpm build` (CI runs the tests before building), and the CLI exits 2.
  '@prismtest/reporter-html': new URL('../../reporter-html/src/index.ts', import.meta.url).href,
  // Imported lazily by `prismtest` when a test launches the `web` or `android` platform.
  '@prismtest/web': new URL('../../web/src/index.ts', import.meta.url).href,
  '@prismtest/android': new URL('../../android/src/index.ts', import.meta.url).href,
};
/**
 * Source directories whose .ts files are compiled with TypeScript's transpileModule (with the
 * repo's emit settings) instead of being stripped by Node: @prismtest/web uses parameter
 * properties, which strip-only mode rejects; so does @prismtest/api (its cookie jar).
 */
const TRANSPILE: readonly string[] = [
  new URL('../../web/src/', import.meta.url).href,
  new URL('../../api/src/', import.meta.url).href,
];
const TYPESCRIPT = pathToFileURL(createRequire(import.meta.url).resolve('typescript')).href;
const TRANSPILE_HOOK = `(url, source) => {
  if (!url.endsWith('.ts') || !${JSON.stringify(TRANSPILE)}.some((dir) => url.startsWith(dir))) return undefined;
  const ts = createRequire(${JSON.stringify(TYPESCRIPT)})(fileURLToPath(${JSON.stringify(TYPESCRIPT)}));
  const text = typeof source === 'string' ? source : new TextDecoder().decode(source);
  const { outputText } = ts.transpileModule(text, {
    fileName: fileURLToPath(url),
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: true,
    },
  });
  return { format: 'module', source: outputText, shortCircuit: true };
}`;
const RETRY_AS_TS = `(error, specifier, parent) =>
  error?.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier) &&
  /\\.js$/.test(specifier) && /\\.ts$/.test(parent ?? '')`;
/** For Node without module.registerHooks (before 22.15): async hooks on the loader thread. */
const ASYNC_HOOKS = `
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const MAP = ${JSON.stringify(SOURCES)};
const retryAsTs = ${RETRY_AS_TS};
const transpile = ${TRANSPILE_HOOK};
export async function load(url, context, next) {
  const loaded = await next(url, context);
  return transpile(url, loaded.source) ?? loaded;
}
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(MAP, specifier)) return { url: MAP[specifier], shortCircuit: true };
  try {
    return await next(specifier, context);
  } catch (error) {
    if (retryAsTs(error, specifier, context.parentURL)) return next(specifier.replace(/\\.js$/, '.ts'), context);
    throw error;
  }
}
`;
/**
 * The hook module given to --import. It uses the synchronous module.registerHooks where Node
 * has it: newer versions deprecate module.register (DEP0205) and would warn on stderr.
 */
const REGISTER = `import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
const { createRequire } = nodeModule;
const MAP = ${JSON.stringify(SOURCES)};
const retryAsTs = ${RETRY_AS_TS};
const transpile = ${TRANSPILE_HOOK};
if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      return transpile(url, loaded.source) ?? loaded;
    },
    resolve(specifier, context, next) {
      if (Object.hasOwn(MAP, specifier)) return { url: MAP[specifier], shortCircuit: true };
      try {
        return next(specifier, context);
      } catch (error) {
        if (retryAsTs(error, specifier, context.parentURL)) return next(specifier.replace(/\\.js$/, '.ts'), context);
        throw error;
      }
    },
  });
} else {
  nodeModule.register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(ASYNC_HOOKS)}`)});
}
`;

/**
 * Node's own warnings (ExperimentalWarning for type stripping on 22.12 to 22.17, deprecations)
 * go to stderr next to Prism's messages. Assertions on stderr ignore them, so the tests pass with
 * warnings on (PRISM_E2E_NODE_WARNINGS=1) and off (the default: --disable-warning).
 */
function withoutNodeWarnings(stderr: string): string {
  return stderr
    .split(/(?<=\n)/)
    .filter((line) => !line.startsWith('(node:') && !line.startsWith('(Use `node --trace-'))
    .join('');
}

/**
 * Runs the `prism` binary from its source in `cwd`, with the resolve and load hooks in
 * `register` (inherited by the workers through --import).
 */
function runPrism(
  register: string,
  cwd: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string; rawStderr: string }> {
  // Node 22.12 to 22.17 need the flag for the .ts binary and config; later versions strip by default.
  const strip = (process.features as { typescript?: unknown }).typescript
    ? []
    : ['--experimental-strip-types'];
  // --import takes a URL: a bare Windows path (C:\…) would read as a URL scheme.
  const hooks = pathToFileURL(register).href;
  const quiet =
    process.env['PRISM_E2E_NODE_WARNINGS'] === '1'
      ? []
      : ['--disable-warning=ExperimentalWarning', '--disable-warning=DEP0205'];
  const child = spawn(process.execPath, [...strip, ...quiet, '--import', hooks, BIN, ...args], {
    cwd,
    env: {
      ...process.env,
      NO_COLOR: '1',
      FORCE_COLOR: undefined,
      CI: undefined,
      PRISM_DEBUG: undefined,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (t: string) => (stdout += t));
  child.stderr.setEncoding('utf8').on('data', (t: string) => (stderr += t));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) =>
      resolve({ code, stdout, stderr: withoutNodeWarnings(stderr), rawStderr: stderr }),
    );
  });
}

describe('end-to-end source map', () => {
  // The e2e tests run before `pnpm build` in CI: a workspace package missing from SOURCES would
  // resolve to its dist/, which does not exist yet, and `prism` would exit 2 (P0-25e CI failure).
  it('maps every workspace dependency of prismtest to its source', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
    };
    const workspace = Object.keys(manifest.dependencies).filter((name) =>
      manifest.dependencies[name]?.startsWith('workspace:'),
    );
    expect(workspace.filter((name) => !Object.hasOwn(SOURCES, name))).toEqual([]);
  });
});

/**
 * A message for an assertion on a `prism` run: its exit code, stdout and stderr, so a failure in
 * CI (for example exit code 2 from a config or load error) says why without a rerun.
 */
function explain(run: { code: number | null; stdout: string; stderr: string }): string {
  return `prism exited with ${String(run.code)}.\n--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`;
}

describe('prism binary end to end', () => {
  let dir = '';
  let register = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-e2e-'));
    register = join(dir, 'hooks', 'register.mjs');
    await writeFiles(dir, {
      'hooks/register.mjs': REGISTER,
      'project/prism.config.ts': `import { defineConfig } from 'prismtest';

const workers: number = 2;
export default defineConfig({
  testDir: 'tests',
  workers,
  reporters: ['list', ['junit', { outputFile: 'out/junit.xml' }]],
});
`,
      'project/tests/math.test.ts': `import { test } from 'prismtest';

test.describe('math @smoke', () => {
  test('adds', () => {
    if (1 + 1 !== 2) throw new Error('math is broken');
  });
});

test('divides', () => {
  console.log('dividing by zero');
  throw new Error('expected 1 / 0 to throw');
});
`,
      'project/tests/other.test.mjs': `import { test } from 'prismtest';
test('other passes', () => {});
`,
      'project/bad.config.mjs': 'export default { testDir: "tests", retry: 1 };\n',
      'project/typo.config.mjs':
        'export default { testDir: "tests", use: { platform: "web", headles: true } };\n',
      'project/projects.config.mjs': `export default {
  testDir: 'tests',
  testMatch: 'other.test.mjs',
  workers: 2,
  projects: [{ name: 'alpha', use: { headless: true } }, { name: 'beta' }],
  reporters: [
    'list',
    ['junit', { outputFile: 'out/projects-junit.xml' }],
    ['html', { outputFile: 'out/projects.html' }],
  ],
};
`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const prism = (args: string[]) => runPrism(register, join(dir, 'project'), args);

  it('runs the project with its prism.config.ts, prints the list report, writes JUnit and exits 1 on a failure', async () => {
    const run = await prism(['test']);
    const { code, stdout } = run;
    expect(code, explain(run)).toBe(1);
    expect(stdout).toContain('Running 2 test files with 2 workers');
    expect(stdout).toContain('  ✓ math.test.ts › math @smoke › adds');
    expect(stdout).toContain('  ✘ math.test.ts › divides');
    expect(stdout).toContain('  ✓ other.test.mjs › other passes');
    expect(stdout).toContain('Error: expected 1 / 0 to throw');
    expect(stdout).toContain('--- stdout ---\n    dividing by zero');
    expect(stdout).toMatch(/ {2}1 failed, 2 passed \(/);
    const junit = readFileSync(join(dir, 'project', 'out', 'junit.xml'), 'utf8');
    expect(junit).toContain('tests="3"');
  }, 60_000);

  it('runs only what --grep and file filters select, and exits 0', async () => {
    const grep = await prism(['test', '--grep', '@smoke', '--workers', '1']);
    expect(grep.stdout).toContain('✓ math.test.ts › math @smoke › adds');
    expect(grep.stdout).not.toContain('divides');
    expect(grep.stdout).toMatch(/ {2}1 passed \(/);
    expect(grep.code, explain(grep)).toBe(0);

    const filtered = await prism(['test', 'other']);
    expect(filtered.stdout).toContain('Running 1 test file with 1 worker');
    expect(filtered.stdout).toMatch(/ {2}1 passed \(/);
    expect(filtered.code, explain(filtered)).toBe(0);
  }, 60_000);

  it('uses only the reporters given with --reporter', async () => {
    await rm(join(dir, 'project', 'out'), { recursive: true, force: true });
    const run = await prism(['test', '--reporter', 'junit', '--retries', '1']);
    const { code, stdout } = run;
    expect(code, explain(run)).toBe(1);
    expect(stdout).not.toContain('Running');
    expect(existsSync(join(dir, 'project', 'out', 'junit.xml'))).toBe(true);
    expect(readFileSync(join(dir, 'project', 'out', 'junit.xml'), 'utf8')).toContain('<rerunError');
  }, 60_000);

  it('exits 2 with a one-line message for usage and config errors', async () => {
    const workers = await prism(['test', '--workers', '0']);
    expect(workers.code, explain(workers)).toBe(2);
    expect(workers.stderr).toBe(
      'prism: --workers must be a whole number >= 1, but got "0". For example: --workers 2.\n',
    );
    // Prism itself adds no Node warnings: with the expected ones disabled, stderr is only Prism's.
    if (process.env['PRISM_E2E_NODE_WARNINGS'] !== '1') {
      expect(workers.rawStderr).toBe(workers.stderr);
    }

    const config = await prism(['test', '--config', 'bad.config.mjs']);
    expect(config.code, explain(config)).toBe(2);
    expect(config.stderr).toMatch(
      /^prism: Unknown option "retry" in bad\.config\.mjs\. Did you mean "retries"\?/,
    );
    expect(config.stderr).not.toContain('    at ');

    // A typo in a driver option of use (launch.md §9.4): caught in the host, before any worker or browser starts.
    const typo = await prism(['test', '--config', 'typo.config.mjs']);
    expect(typo.code, explain(typo)).toBe(2);
    expect(typo.stderr).toMatch(
      /^prism: use\.headles is not an option of platform "web" \(@prismtest\/web\)\. Did you mean "headless"\? Options of @prismtest\/web: browser, executablePath, args, .* This was checked before any worker started, .* If a plugin registers "web" in test files only, register it in prism\.config\.ts too\.\n$/,
    );
    expect(typo.stdout).toBe('');

    const reporter = await prism(['test', '--reporter', 'prism-reporter-does-not-exist']);
    expect(reporter.code, explain(reporter)).toBe(2);
    expect(reporter.stderr).toBe(
      'prism: The reporter "prism-reporter-does-not-exist" needs the package prism-reporter-does-not-exist, which is not installed. Install it with: npm install --save-dev prism-reporter-does-not-exist (or pnpm add -D, yarn add -D).\n',
    );
  }, 60_000);

  it('runs every project, or the --project ones, and carries the project into each report', async () => {
    const run = await prism(['test', '--config', 'projects.config.mjs']);
    expect(run.code, explain(run)).toBe(0);
    expect(run.stdout).toContain('Running 1 test file in 2 projects (alpha, beta) with 2 workers');
    expect(run.stdout).toContain('✓ [alpha] other.test.mjs › other passes');
    expect(run.stdout).toContain('✓ [beta] other.test.mjs › other passes');
    const junit = readFileSync(join(dir, 'project', 'out', 'projects-junit.xml'), 'utf8');
    expect(junit).toContain('<testsuite name="alpha › other.test.mjs"');
    expect(junit).toContain('<testsuite name="beta › other.test.mjs"');
    expect(junit).toContain('classname="beta › other.test.mjs"');
    const html = readFileSync(join(dir, 'project', 'out', 'projects.html'), 'utf8');
    expect(html).toContain('<input type="radio" name="project" id="p-1" value="1">');
    expect(html).toContain('<label for="p-1">beta <span>1</span></label>');

    const beta = await prism(['test', '--config', 'projects.config.mjs', '--project', 'beta']);
    expect(beta.code, explain(beta)).toBe(0);
    expect(beta.stdout).toContain('Running 1 test file in 1 project (beta) with 1 worker');
    expect(beta.stdout).not.toContain('[alpha]');

    const typo = await prism(['test', '--config', 'projects.config.mjs', '--project', 'alpah']);
    expect(typo.code, explain(typo)).toBe(2);
    expect(typo.stderr).toBe(
      'prism: --project "alpah" is not a project in projects.config.mjs. Did you mean "alpha"? Projects: alpha, beta.\n',
    );
    expect(typo.stdout).toBe('');
  }, 60_000);

  it('prints the version', async () => {
    const run = await prism(['--version']);
    const { code, stdout } = run;
    expect(code, explain(run)).toBe(0);
    expect(stdout).toBe(`${packageInfo().version}\n`);
  }, 30_000);
});

// End to end for the api fixture (P0-25): `prism test` with use.api against a local server.
describe('api fixture end to end', () => {
  let dir = '';
  let register = '';
  let server: Server | undefined;
  let orderReads = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer e2e-token-4711') {
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'POST' && req.url === '/api/login') {
        res.writeHead(204, { 'set-cookie': 'sid=e2e-sid; HttpOnly' }).end();
      } else if (req.url === '/api/prefs') {
        // Short cookie values (P0-25e): masked in reports wherever they appear as cookies.
        res.writeHead(204, { 'set-cookie': ['consent=true; Path=/', 'tk=a1b; Path=/'] }).end();
      } else if (req.url === '/api/orders/1') {
        orderReads++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'ord_1', state: orderReads >= 2 ? 'paid' : 'pending' }));
      } else {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      }
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    dir = await mkdtemp(join(tmpdir(), 'prism-api-e2e-'));
    register = join(dir, 'hooks', 'register.mjs');
    await writeFiles(dir, {
      'hooks/register.mjs': REGISTER,
      'project/prism.config.ts': `import { defineConfig } from 'prismtest';
export default defineConfig({
  testDir: 'tests',
  workers: 1,
  use: {
    baseUrl: 'http://127.0.0.1:${port}',
    api: { baseUrl: 'http://127.0.0.1:${port}/api', headers: { authorization: 'Bearer e2e-token-4711' } },
  },
});
`,
      'project/tests/orders.test.ts': `import { expect, test } from 'prismtest';
import { validateSchema } from 'prismtest/api';

test('logs in and waits for the order to be paid', async ({ api }) => {
  await expect(api.post('/login')).toHaveStatus(204);
  if (api.session.cookies[0]?.name !== 'sid') throw new Error('no session cookie');
  await expect((signal) => api.get('/orders/1', { signal })).toHaveJsonPath('$.state', 'paid');
  const order = await api.get('/orders/1').json();
  if (!validateSchema(order, { type: 'object', required: ['id'] }).valid) throw new Error('schema');
});

test('reports a failed API assertion without the token', async ({ api }) => {
  console.log('sending Bearer e2e-token-4711');
  await expect(api.get('/orders/404')).toHaveStatus(200);
});
`,
      'project/tests/cookies.test.ts': `import assert from 'node:assert';
import { expect, test } from 'prismtest';

test('reports a failed cookie assertion without cookie values', async ({ api }) => {
  await expect(api.post('/login')).toHaveStatus(204);
  const prefs = await api.get('/prefs');
  console.log('set-cookie: ' + prefs.getSetCookie().join(' | '));
  console.log('cookies:', api.session.cookies);
  console.log('the flag is true, the count is 7');
  assert.deepStrictEqual(api.session.cookies, []);
});
`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await new Promise((resolve) => server?.close(resolve));
  });

  it('runs tests with the api fixture configured by use.api, and masks its token', async () => {
    const run = await runPrism(register, join(dir, 'project'), ['test']);
    const { code, stdout } = run;
    expect(code, explain(run)).toBe(1);
    expect(stdout).toContain('✓ orders.test.ts › logs in and waits for the order to be paid');
    expect(stdout).toContain('✘ orders.test.ts › reports a failed API assertion without the token');
    expect(stdout).toMatch(
      /expect\(GET http:\/\/127\.0\.0\.1:\d+\/api\/orders\/404\)\.toHaveStatus\(200\) failed\. Expected: status 200\. Received: status 404 \(Not Found\)\./,
    );
    expect(stdout).toContain('sending ***');
    expect(stdout).not.toContain('e2e-token-4711');
  }, 60_000);

  it('masks every cookie value, whatever its length, in the list, JUnit and HTML reports (P0-25e)', async () => {
    const project = join(dir, 'project');
    const run = await runPrism(register, project, [
      'test',
      'cookies',
      '--reporter',
      'list,junit,html',
    ]);
    const { code, stdout } = run;
    expect(code, explain(run)).toBe(1);
    expect(stdout).toContain('✘ cookies.test.ts › reports a failed cookie assertion');
    const junit = readFileSync(join(project, 'test-results', 'junit.xml'), 'utf8');
    const html = readFileSync(join(project, 'test-results', 'report.html'), 'utf8');
    for (const [report, text] of Object.entries({ stdout, junit, html })) {
      // The Set-Cookie line printed by the test, and the cookie list in the console and the diff.
      for (const leak of [
        'e2e-sid',
        'consent=true',
        'tk=a1b',
        "'true'",
        "'a1b'",
        '&#39;a1b&#39;',
      ]) {
        expect({ report, leaked: text.includes(leak) ? leak : undefined }).toEqual({
          report,
          leaked: undefined,
        });
      }
      // Unrelated occurrences of the same short strings stay readable.
      expect(text, report).toContain('the flag is true, the count is 7');
    }
    expect(stdout).toContain('set-cookie: consent=***; Path=/ | tk=***; Path=/');
    expect(stdout).toContain("value: '***'");
  }, 60_000);
});

// End to end against a real browser (CORE-1): `prism test` runs specs that use the `app` fixture,
// configured by `use` in prism.config.ts. Skipped without a browser, except in CI or with
// PRISM_REQUIRE_BROWSER=1, like the @prismtest/web integration tests.
const browserPath = findChromium().path;
const browserRequired = Boolean(process.env['CI']) || process.env['PRISM_REQUIRE_BROWSER'] === '1';
if (browserPath === undefined && !browserRequired) {
  console.warn(
    '[prismtest] Skipping the app fixture end-to-end test: no Chrome, Chromium or Edge found. ' +
      'Install one or set PRISM_CHROMIUM_PATH.',
  );
}

const SHOP_PAGE = `<!doctype html>
<html><head><title>Shop</title></head>
<body>
  <label for="name">Name</label>
  <input id="name" data-testid="name">
  <button onclick="setTimeout(() => { document.getElementById('out').textContent = 'Paid by ' + document.getElementById('name').value }, 150)">Pay</button>
  <p id="out" data-testid="out">Not paid</p>
</body></html>`;

describe.skipIf(browserPath === undefined && !browserRequired)(
  'app fixture end to end (real Chromium)',
  () => {
    let dir = '';
    let register = '';
    let server: Server | undefined;

    beforeAll(async () => {
      if (browserPath === undefined) {
        throw new Error(
          `No Chrome, Chromium or Edge found, and CI or PRISM_REQUIRE_BROWSER=1 requires one. Looked in: ${findChromium().searched.join(', ')}. Set PRISM_CHROMIUM_PATH.`,
        );
      }
      server = createServer((_, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(SHOP_PAGE);
      });
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      dir = await mkdtemp(join(tmpdir(), 'prism-app-'));
      register = join(dir, 'hooks', 'register.mjs');
      await writeFiles(dir, {
        'hooks/register.mjs': REGISTER,
        'project/prism.config.ts': `import { defineConfig } from 'prismtest';

export default defineConfig({
  testDir: 'tests',
  workers: 2,
  retries: 0,
  use: { platform: 'web', headless: true, baseUrl: 'http://127.0.0.1:${port}/' },
});
`,
        // Checks, in the worker and before it exits (whose hook would clean up anyway), that the
        // browser of every earlier test in the file has exited and its temporary profile is gone.
        // A Chromium session exposes both as session.browserProcess. Exit is judged by the
        // process handle (`exited` has settled), not by probing the PID, which misreports after
        // PID reuse on Windows and says nothing of child processes (P0-18a). The children are
        // covered by the kill outcome: `close()` emits a PRISM_BROWSER_SHUTDOWN process warning
        // when the browser's process tree was not seen gone (KillOutcome.cleared false).
        // Keep both checks: `exited` also settles on the child's 'error' event, which a failed
        // child.kill() on Windows emits while the browser still runs; only the warning (kill()
        // then reports cleared: false) catches that. The warning listener is process-wide, so a
        // shutdown warning from the other spec file in the same worker fails this check too.
        'project/tests/browsers.ts': `import { existsSync } from 'node:fs';
import type { App } from 'prismtest';

const SHUTDOWN_WARNING_CODE = '${SHUTDOWN_WARNING_CODE}';
const shutdownWarnings: string[] = [];
process.on('warning', (w) => {
  if ((w as NodeJS.ErrnoException).code === SHUTDOWN_WARNING_CODE) shutdownWarnings.push(w.message);
});

interface Started {
  readonly title: string;
  readonly exited: Promise<void>;
  readonly userDataDir: string;
}

/** Whether \`p\` has already settled: its reactions run before the next macrotask. */
function settled(p: Promise<void>): Promise<boolean> {
  return Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
  ]);
}

export function browsers() {
  const started: Started[] = [];
  return {
    remember(title: string, app: App): void {
      const p = (app.session as { browserProcess?: { exited?: Promise<void>; userDataDir: string } })
        .browserProcess;
      if (p === undefined) throw new Error('the session does not expose browserProcess');
      if (!(p.exited instanceof Promise)) throw new Error('browserProcess does not expose exited');
      started.push({ title, exited: p.exited, userDataDir: p.userDataDir });
    },
    async expectClosed(count: number): Promise<void> {
      if (started.length !== count) throw new Error('expected ' + count + ' browsers, saw ' + started.length);
      for (const b of started) {
        if (!(await settled(b.exited))) throw new Error('the browser of "' + b.title + '" has not exited');
        if (existsSync(b.userDataDir)) throw new Error('the profile of "' + b.title + '" is still there: ' + b.userDataDir);
      }
      if (shutdownWarnings.length > 0) {
        throw new Error('a browser did not shut down cleanly: ' + shutdownWarnings.join('; '));
      }
    },
  };
}
`,
        'project/tests/shop.test.ts': `import { by, expect, launch, test } from 'prismtest';
import { browsers } from './browsers.ts';

const started = browsers();

test('pays with the app fixture', async ({ app }) => {
  started.remember('pays', app);
  if (app.platform !== 'web') throw new Error('expected a web app, got ' + app.platform);
  await app.navigate('/shop');
  await app.fill(by.testId('name'), 'Ada');
  await app.tap(by.role('button', { name: 'Pay' }));
  await expect(app.find(by.testId('out'))).toHaveText('Paid by Ada');
  const shot = await app.screenshot();
  if (shot.format !== 'png' || shot.data.length === 0) throw new Error('no screenshot');
});

test('launch() takes the config defaults, and call options win', async () => {
  const second = await launch({ viewport: { width: 400, height: 300 } });
  started.remember('launch()', second);
  try {
    await second.navigate('/');
    await expect(second.find(by.role('button', { name: 'Pay' }))).toBeVisible();
    if (second.info.device.screen.width !== 400) throw new Error('viewport not applied');
  } finally {
    await second.close();
  }
});

test('closed the browsers of the passed tests', async () => {
  await started.expectClosed(2);
});
`,
        'project/tests/fail.test.ts': `import { by, expect, test } from 'prismtest';
import { browsers } from './browsers.ts';

const started = browsers();

test('reports a missing element', async ({ app }) => {
  started.remember('fails', app);
  await app.navigate('/');
  await expect(app.find(by.text('Refund'))).toBeVisible({ timeoutMs: 300 });
});

test('closed the browser of the failed test', async () => {
  await started.expectClosed(1);
});
`,
      });
    });
    afterAll(async () => {
      await new Promise((resolve) => server?.close(resolve));
      if (dir !== '') await rm(dir, { recursive: true, force: true });
    });

    it('runs specs with a fresh app per test from prism.config.ts and reports failures', async () => {
      const run = await runPrism(register, join(dir, 'project'), ['test']);
      const { code, stdout, stderr } = run;
      expect(code, explain(run)).toBe(1);
      expect(stderr).toBe('');
      expect(stdout).toContain('✓ shop.test.ts › pays with the app fixture');
      expect(stdout).toContain(
        '✓ shop.test.ts › launch() takes the config defaults, and call options win',
      );
      expect(stdout).toContain('✘ fail.test.ts › reports a missing element');
      expect(stdout).toContain('toBeVisible');
      // The app fixture closed each browser after a passing and a failing test (launch.md §7).
      expect(stdout).toContain('✓ shop.test.ts › closed the browsers of the passed tests');
      expect(stdout).toContain('✓ fail.test.ts › closed the browser of the failed test');
      expect(stdout).toMatch(/ {2}1 failed, 4 passed \(/);
    }, 120_000);
  },
);
