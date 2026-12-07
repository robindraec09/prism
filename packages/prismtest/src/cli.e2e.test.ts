/**
 * End-to-end tests of the `prism` bin: each test spawns `node src/cli.ts` on a
 * temporary project and checks exit codes, console output and the JUnit file.
 * The workspace packages are not built during `pnpm test`, so a small resolve
 * hook maps `prismtest` and `@prismtest/*` to their sources, which Node
 * loads with `--experimental-transform-types`. The built bin is checked by `pnpm build` plus the
 * smoke run described in the PR.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const src = (rel: string) => new URL(rel, import.meta.url).href;
const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const SOURCES: Record<string, string> = {
  prismtest: src('./index.ts'),
  '@prismtest/core': src('../../core/src/index.ts'),
  '@prismtest/reporter-junit': src('../../reporter-junit/src/index.ts'),
  '@prismtest/web': src('../../web/src/index.ts'),
  '@prismtest/android': src('../../android/src/index.ts'),
};

/** Maps the packages to their sources, and `./x.js` imports from `.ts` files to `./x.ts`. */
const HOOKS = `
const SOURCES = ${JSON.stringify(SOURCES)};
export async function resolve(specifier, context, next) {
  const mapped = SOURCES[specifier];
  if (mapped !== undefined) return { url: mapped, shortCircuit: true };
  try {
    return await next(specifier, context);
  } catch (error) {
    const parent = context.parentURL ?? '';
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^\\.{1,2}\\//.test(specifier) &&
        /\\.js$/.test(specifier) && /\\.ts$/.test(parent)) {
      return next(specifier.replace(/\\.js$/, '.ts'), context);
    }
    throw error;
  }
}
`;

interface Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

let root = '';
let register = '';

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'prism-cli-'));
  await writeFile(join(root, 'hooks.mjs'), HOOKS);
  register = join(root, 'register.mjs');
  await writeFile(
    register,
    `import { register } from 'node:module';\nregister('./hooks.mjs', import.meta.url);\n`,
  );
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function project(name: string, files: Record<string, string>): Promise<string> {
  const dir = join(root, name);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(join(dir, file, '..'), { recursive: true });
    await writeFile(join(dir, file), content);
  }
  return dir;
}

/** Spawns `prism <args>` in `cwd`; `onStart` gets the child, for signals. */
function prism(
  args: string[],
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; onStart?: (child: ReturnType<typeof spawn>) => void } = {},
): Promise<Run> {
  const nodeArgs = [
    // Transform, not just strip: @prismtest/web's sources use parameter properties. Users run
    // the built JavaScript; workers inherit the flag.
    '--experimental-transform-types',
    '--disable-warning=ExperimentalWarning',
    '--import',
    pathToFileURL(register).href,
    CLI,
    ...args,
  ];
  // CI is set on CI machines and would turn on forbidOnly; NO_COLOR keeps output plain.
  const env = { ...process.env, CI: '', NO_COLOR: '1', FORCE_COLOR: '', ...options.env };
  const child = spawn(process.execPath, nodeArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  options.onStart?.(child);
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

const CONFIG = `export default {
  testDir: 'tests',
  workers: 2,
  retries: 1,
  reporters: ['list', ['junit', { outputFile: 'out/junit.xml' }]],
};
`;

const TESTS: Record<string, string> = {
  'tests/pass.test.ts': `import { test } from 'prismtest';
test.describe('math', () => {
  test('adds', () => {
    const sum: number = 1 + 1;
    if (sum !== 2) throw new Error('bad math');
  });
});
`,
  'tests/flaky.test.ts': `import { test } from 'prismtest';
test('passes on retry', (_, testInfo) => {
  if (testInfo.retry === 0) throw new Error('first attempt fails');
});
`,
  'tests/fail.test.mjs': `import { PrismAssertionError, test } from 'prismtest';
test('shows the total', () => {
  throw new PrismAssertionError({
    message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.',
    matcher: 'toHaveText',
    negated: false,
    expected: 'Paid',
    actual: 'Pending',
  });
});
`,
};

describe('prism test', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await project('app', { 'prism.config.mjs': CONFIG, ...TESTS });
  });

  it('exits 0 when every test passes, flaky ones included, and writes JUnit', async () => {
    const run = await prism(['test', 'pass', 'flaky'], dir);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Running 2 test files with 2 workers');
    expect(run.stdout).toContain('  ok    pass.test.ts > math > adds');
    expect(run.stdout).toContain('  retry flaky.test.ts > passes on retry');
    expect(run.stdout).toContain('  flaky flaky.test.ts > passes on retry (retry 1)');
    expect(run.stdout).toMatch(/1 passed, 1 flaky \(\d/);
    const xml = readFileSync(join(dir, 'out', 'junit.xml'), 'utf8');
    expect(xml).toContain('tests="2"');
    expect(xml).toContain('<flakyError');
    expect(xml).not.toContain('shows the total');
  }, 60_000);

  it('exits 1 when a test fails, with expected and received in the console and JUnit', async () => {
    const run = await prism(['test'], dir);
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('  FAIL  fail.test.mjs > shows the total (retry 1)');
    expect(run.stdout).toContain('Failed (1):');
    expect(run.stdout).toContain("Expected: 'Paid'");
    expect(run.stdout).toContain("Received: 'Pending'");
    expect(run.stdout).toMatch(/1 passed, 1 flaky, 1 failed \(\d/);
    const xml = readFileSync(join(dir, 'out', 'junit.xml'), 'utf8');
    expect(xml).toContain('tests="3"');
    expect(xml).toContain('failures="1"');
    expect(xml).toContain('Received: &apos;Pending&apos;');
  }, 60_000);

  it('lets flags win over the config: --retries 0 makes the flaky test fail, --shard, --reporter', async () => {
    const run = await prism(['test', '--retries', '0', '--reporter', 'list', 'flaky'], dir);
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('  FAIL  flaky.test.ts > passes on retry');
    const shard = await prism(['test', '--shard', '2/3', '--workers', '1', '--reporter', 'list'], dir);
    // Sorted files: fail.test.mjs, flaky.test.ts, pass.test.ts; shard 2/3 is flaky.test.ts.
    expect(shard.stdout).toContain('Running 1 test file with 1 worker, shard 2/3');
    expect(shard.stdout).toContain('flaky.test.ts > passes on retry');
    expect(shard.code).toBe(0);
  }, 60_000);

  it('exits 1 for a forbidden test.only', async () => {
    const only = await project('only', {
      'a.test.mjs': `import { test } from 'prismtest';\ntest.only('focused', () => {});\ntest('other', () => {});\n`,
    });
    expect((await prism(['test'], only)).code).toBe(0);
    const run = await prism(['test', '--forbid-only'], only);
    expect(run.code).toBe(1);
    expect(run.stdout).toContain('but forbidOnly is set');
  }, 60_000);

  it('exits 2 for usage and config errors and when no file matches', async () => {
    const usage = await prism(['test', '--shard', '5/2'], dir);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain('Option --shard must be "i/n"');
    const none = await prism(['test', 'no-such-test'], dir);
    expect(none.code).toBe(2);
    expect(none.stdout).toContain('whose path contains "no-such-test"');
    // @prismtest/reporter-html (P0-07b) is not a dependency yet. Once it is, update this.
    const html = await prism(['test', '--reporter', 'html'], dir);
    expect(html.code).toBe(2);
    expect(html.stderr).toContain(
      'The html reporter needs @prismtest/reporter-html, which is not installed.',
    );
  }, 60_000);

  it('loads a TypeScript config that imports defineConfig from prismtest', async () => {
    const ts = await project('ts-config', {
      'prism.config.ts': `import { defineConfig, type PrismConfig } from 'prismtest';
const reporters: PrismConfig['reporters'] = ['list', 'junit'];
export default defineConfig({ testDir: 'specs', reporters });
`,
      'specs/one.spec.ts': `import { test } from 'prismtest';\ntest('one', () => {});\n`,
    });
    const run = await prism(['test'], ts);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('one.spec.ts > one');
    expect(existsSync(join(ts, 'test-results', 'junit.xml'))).toBe(true);
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'cancels on Ctrl+C: reporters still finish, then the process ends by SIGINT',
    async () => {
      const started = join(root, 'started');
      const slow = await project('slow', {
        'prism.config.mjs': `export default { reporters: ['list', 'junit'] };\n`,
        'slow.test.mjs': `import { writeFileSync } from 'node:fs';
import { test } from 'prismtest';
test('waits forever', async (_, testInfo) => {
  writeFileSync(${JSON.stringify(started)}, 'yes');
  await new Promise((resolve) => testInfo.signal.addEventListener('abort', resolve));
});
`,
      });
      const run = await prism(['test'], slow, {
        onStart: (child) => {
          const timer = setInterval(() => {
            if (existsSync(started)) {
              clearInterval(timer);
              child.kill('SIGINT');
            }
          }, 50);
          child.on('close', () => clearInterval(timer));
        },
      });
      expect(run.signal).toBe('SIGINT');
      expect(run.stdout).toContain('The run was interrupted by SIGINT.');
      const xml = readFileSync(join(slow, 'test-results', 'junit.xml'), 'utf8');
      expect(xml).toContain('waits forever');
    },
    60_000,
  );
});

describe('prism doctor', () => {
  // A bare environment: no SDKs, so no adb server is started by the test.
  const bare = {
    PATH: '',
    ANDROID_HOME: '',
    ANDROID_SDK_ROOT: '',
    JAVA_HOME: '',
    PRISM_CHROMIUM_PATH: '',
  };

  it('prints JSON and exits 0 when nothing required is missing, 1 when it is', async () => {
    const run = await prism(['doctor', '--json'], root, { env: bare });
    expect(run.code).toBe(0);
    const report = JSON.parse(run.stdout) as { ok: boolean; checks: { id: string; status: string }[] };
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual([
      'node',
      'typescript',
      'chromium',
      'android-sdk',
      'adb',
      'android-devices',
      'java',
      'xcode',
      'package-manager',
    ]);
    const required = await prism(['doctor', '--require', 'android'], root, { env: bare });
    expect(required.code).toBe(1);
    expect(required.stdout).toContain('fail    Android SDK');
    expect(required.stdout).toContain('Fix: Install Android Studio');
  }, 60_000);
});
