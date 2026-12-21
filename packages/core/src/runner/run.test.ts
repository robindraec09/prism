import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { registerDriver } from '../launch/registry.js';
import { runTests, workerExecArgv } from './run.js';
import type { Reporter, RunConfig, RunResult, TestCaseResult } from './types.js';

/** Test files import core from its sources, as a user's files import `prismtest`. */
const CORE = new URL('../index.ts', import.meta.url).href;
const SECRET = 'hunter2-s3cret';

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), content);
  }
}

/**
 * A file whose first test waits at a barrier until two slow files have started, so
 * the run proves that two workers ran at the same time without relying on sleeps.
 */
const slowFile = (name: string) => `
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from '${CORE}';
import { server } from './fixtures.js';

const it = test.extend(server);
const barrier = fileURLToPath(new URL('./barrier/', import.meta.url));

it.describe('${name}', () => {
  it('one', async ({ server }) => {
    if (server.setups !== 1) throw new Error('worker fixture set up ' + server.setups + ' times');
    console.log('${name} pid=' + process.pid);
    mkdirSync(barrier, { recursive: true });
    writeFileSync(barrier + '${name}', String(process.pid));
    const deadline = Date.now() + 20_000;
    while (readdirSync(barrier).length < 2) {
      if (Date.now() > deadline) throw new Error('only one slow file started');
      await new Promise((r) => setTimeout(r, 10));
    }
  });
  it('two', async ({ server }, testInfo) => {
    if (server.workerIndex !== testInfo.workerIndex) throw new Error('wrong worker');
  });
});
`;

const FILES: Record<string, string> = {
  // A TypeScript helper imported as ./fixtures.js: the worker's resolve hook finds the .ts.
  'fixtures.ts': `
import type { WorkerInfo } from '${CORE}';
let setups = 0;
export const server = {
  server: [
    async (_: unknown, use: (v: { setups: number; workerIndex: number }) => Promise<void>, info: WorkerInfo) => {
      setups++;
      await use({ setups, workerIndex: info.workerIndex });
    },
    { scope: 'worker' },
  ],
} as const;
`,
  'a-slow.test.ts': slowFile('a'),
  'b-crash.test.ts': `
import { test } from '${CORE}';
test('exits the process', () => {
  // The write callback runs once the host has the text, so it is not lost to process.exit().
  return new Promise(() => {
    process.stderr.write('about to exit\\n', () => process.exit(3));
  });
});
test.skip('stays skipped', () => {});
test('runs after the crash', () => {});
`,
  'c-slow.test.ts': slowFile('c'),
  'd-mixed.test.ts': `
import { PrismAssertionError, act, test } from '${CORE}';

// Retries run in a fresh worker process, so module state starts over: use testInfo.retry.

test('flaky', (_, testInfo) => {
  if (testInfo.retry === 0) throw new Error('first attempt fails');
});

test('asserts', () => {
  throw new PrismAssertionError({
    message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.',
    matcher: 'toHaveText',
    negated: false,
    expected: 'Paid',
    actual: 'Pending',
  });
});

test('types a secret', { retries: 0 }, async () => {
  const session = { capabilities: new Set(), type: async () => ({ at: { x: 0, y: 0 } }) };
  await act(session as never, undefined, { kind: 'type', text: '${SECRET}', secret: true });
  console.log('typed ${SECRET}');
  throw new Error('login failed for ${SECRET}');
});

test('unhandled rejection', async () => {
  void Promise.reject(new Error('nobody awaited me'));
  await new Promise((r) => setTimeout(r, 50));
});

test.skip('skipped', () => {});
`,
  'e-slow.test.ts': slowFile('e'),
  'helpers/not-a-test.ts': `throw new Error('must not be imported');`,
};

describe('runTests with real worker processes', () => {
  let dir = '';
  let result: RunResult;
  const events: string[] = [];
  const outputs: string[] = [];
  const reported: unknown[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-run-'));
    await writeFiles(dir, FILES);
    const recorder: Reporter = {
      onBegin: (info) => {
        events.push(`begin ${info.files.length} files, ${info.workers} workers`);
        reported.push(info);
      },
      onTestBegin: (test, attempt) => {
        events.push(`testBegin ${test.title} ${attempt}`);
      },
      onTestEnd: (test, attempt) => {
        events.push(`testEnd ${test.title} ${attempt.attempt} ${attempt.status}`);
        reported.push(attempt);
      },
      onOutput: (output) => {
        outputs.push(output.text);
      },
      onError: (error) => {
        events.push(`error ${error.relativeFile ?? ''}`);
        reported.push(error);
      },
      onEnd: (r) => {
        events.push(`end ${r.status}`);
      },
    };
    result = await runTests({
      testDir: dir,
      testIgnore: ['barrier/**'],
      workers: 2,
      retries: 1,
      timeoutMs: 30_000,
      forbidOnly: false,
      reporters: [recorder],
    });
  }, 90_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const byTitle = (title: string): TestCaseResult => {
    const found = result.tests.find((t) => t.title === title);
    if (found === undefined) throw new Error(`no test ${title}`);
    return found;
  };

  it('runs every matching file, two at a time in separate processes, and fails the run', () => {
    expect(result.files.map((f) => f.slice(dir.length + 1).replace(/\\/g, '/'))).toEqual([
      'a-slow.test.ts',
      'b-crash.test.ts',
      'c-slow.test.ts',
      'd-mixed.test.ts',
      'e-slow.test.ts',
    ]);
    expect(result.status).toBe('failed');
    expect(result.workers).toBe(2);
    const slow = result.tests.filter((t) => t.title === 'one' || t.title === 'two');
    expect(slow).toHaveLength(6);
    expect(slow.map((t) => t.outcome)).toEqual(Array(6).fill('passed'));
    // The barrier only opens when two slow files run at once, in two processes.
    const pids = new Set(outputs.flatMap((o) => /pid=(\d+)/.exec(o)?.[1] ?? []));
    expect(pids.size).toBeGreaterThanOrEqual(2);
  });

  it('reports a flaky test, an assertion with expected/actual, and skipped tests', () => {
    expect(byTitle('flaky').outcome).toBe('flaky');
    expect(byTitle('flaky').attempts.map((a) => a.status)).toEqual(['failed', 'passed']);
    const asserts = byTitle('asserts');
    expect(asserts.outcome).toBe('failed');
    expect(asserts.attempts).toHaveLength(2);
    expect(asserts.attempts[0]?.errors[0]).toMatchObject({
      name: 'PrismAssertionError',
      code: 'assertion-failed',
      isAssertion: true,
      matcher: 'toHaveText',
      expected: "'Paid'",
      actual: "'Pending'",
    });
    expect(byTitle('skipped').outcome).toBe('skipped');
    expect(result.stats).toMatchObject({ passed: 7, flaky: 1, skipped: 2 });
  });

  it('runs each retry in a fresh worker process', () => {
    const [first, retry] = byTitle('flaky').attempts;
    expect(first?.workerIndex).not.toBe(retry?.workerIndex);
  });

  it('records call sites and relative IDs', () => {
    const asserts = byTitle('asserts');
    expect(asserts.id).toBe('d-mixed.test.ts#1');
    expect(asserts.relativeFile).toBe('d-mixed.test.ts');
    expect(asserts.location).toMatchObject({ file: asserts.file, line: 10 });
  });

  it('fails the test whose worker exited, retries it, and runs the rest of the file in a replacement', () => {
    const exited = byTitle('exits the process');
    expect(exited.outcome).toBe('failed');
    expect(exited.attempts.map((a) => a.status)).toEqual(['failed', 'failed']);
    expect(exited.attempts[0]?.errors[0]?.message).toContain(
      'The worker process exited unexpectedly (exit code 3) while this test was running',
    );
    expect(exited.attempts[0]?.stderr.join('')).toContain('about to exit');
    expect(byTitle('runs after the crash').outcome).toBe('passed');
    expect(byTitle('stays skipped').outcome).toBe('skipped');
    expect(result.tests.filter((t) => t.relativeFile === 'e-slow.test.ts')).toHaveLength(2);
  });

  it('fails a test with an unhandled rejection it caused', () => {
    expect(byTitle('unhandled rejection').attempts[0]?.errors[0]?.message).toBe(
      'nobody awaited me',
    );
  });

  it('captures output per attempt', () => {
    const one = result.tests.find((t) => t.titlePath.join(' > ') === 'a > one');
    expect(one?.attempts[0]?.stdout.join('')).toMatch(/^a pid=\d+\n$/);
  });

  it('never reports text typed with secret: true', () => {
    const secretTest = byTitle('types a secret');
    expect(secretTest.attempts[0]?.errors[0]?.message).toBe('login failed for ***');
    expect(secretTest.attempts[0]?.stdout.join('')).toBe('typed ***\n');
    for (const value of [result, reported, outputs]) {
      expect(JSON.stringify(value)).not.toContain(SECRET);
    }
  });

  it('calls reporters in order: begin, per-attempt begin/end, end', () => {
    expect(events[0]).toBe('begin 5 files, 2 workers');
    expect(events[events.length - 1]).toBe('end failed');
    const flaky = events.filter((e) => e.includes(' flaky '));
    expect(flaky).toEqual([
      'testBegin flaky 0',
      'testEnd flaky 0 failed',
      'testBegin flaky 1',
      'testEnd flaky 1 passed',
    ]);
    expect(events).toContain('testEnd skipped 0 skipped');
    expect(events).not.toContain('testBegin skipped 0');
  });
});

describe('runTests with a cookie-pair cap (maxCookiePairs)', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-run-cookie-cap-'));
    await writeFiles(dir, {
      // Past this worker's cap of 2: a3 is not registered, so it stays readable.
      'a.test.mjs': `import { registerCookiePair, test } from '${CORE}';
test('registers three', () => {
  for (const name of ['a1', 'a2', 'a3']) registerCookiePair(name, '7');
  console.log('a1=7 a2=7 a3=7');
});
`,
      // Under a worker's cap, but the host keeps every worker's pairs.
      'b.test.mjs': `import { registerCookiePair, test } from '${CORE}';
test('registers two', () => {
  for (const name of ['b1', 'b2']) registerCookiePair(name, '7');
});
`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A test that registers `names` (value `7`), waits until both files run, and prints them. */
  const barrierFile = (
    tag: string,
    names: string[],
  ) => `import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerCookiePair, test } from '${CORE}';
const barrier = fileURLToPath(new URL('./barrier/', import.meta.url));
test('${tag}', async () => {
  for (const name of ${JSON.stringify(names)}) registerCookiePair(name, '7');
  mkdirSync(barrier, { recursive: true });
  writeFileSync(barrier + '${tag}', '');
  const deadline = Date.now() + 20_000;
  while (readdirSync(barrier).length < 2) {
    if (Date.now() > deadline) throw new Error('the other file did not start');
    await new Promise((r) => setTimeout(r, 10));
  }
  console.log(${JSON.stringify(names.map((n) => n + '=7').join(' '))});
});
`;

  async function runCollectingWarnings(config: RunConfig): Promise<{
    result: RunResult;
    warnings: Error[];
  }> {
    const warnings: Error[] = [];
    const listener = (w: Error): void => {
      if ((w as NodeJS.ErrnoException).code === 'PRISM_COOKIE_PAIR_CAP') warnings.push(w);
    };
    process.on('warning', listener);
    try {
      const result = await runTests(config);
      // process.emitWarning delivers on a later tick.
      await new Promise((r) => setImmediate(r));
      return { result, warnings };
    } finally {
      process.off('warning', listener);
    }
  }

  it('stops registering pairs at the cap and warns once per run, naming the setting', async () => {
    const { result, warnings } = await runCollectingWarnings({
      testDir: dir,
      workers: 2,
      forbidOnly: false,
      maxCookiePairs: 2,
    });
    expect(result.stats).toMatchObject({ total: 2, passed: 2 });
    const a = result.tests.find((t) => t.title === 'registers three');
    expect(a?.attempts[0]?.stdout.join('')).toBe('a1=*** a2=*** a3=7\n');
    // The worker of a.test.mjs and the host (5 pairs from two files) both reach the cap.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('This run reached maxCookiePairs (2)');
    expect(warnings[0]?.message).toContain('raise maxCookiePairs in prism.config.ts');
  }, 30_000);

  it('gives the host the cap of every worker: no warning when no worker reaches it', async () => {
    // Two files of two pairs each, held at a barrier so they run in two workers at once: each
    // worker holds 2 pairs (its cap), the host 4 (2 x 2 workers), and nothing is refused.
    await writeFiles(dir, {
      'host/one.test.mjs': barrierFile('one', ['h1', 'h2']),
      'host/two.test.mjs': barrierFile('two', ['h3', 'h4']),
    });
    const outputs: string[] = [];
    const { result, warnings } = await runCollectingWarnings({
      testDir: dir,
      testMatch: 'host/*.test.mjs',
      workers: 2,
      forbidOnly: false,
      maxCookiePairs: 2,
      reporters: [{ onOutput: (o) => void outputs.push(o.text) }],
    });
    expect(result.stats).toMatchObject({ total: 2, passed: 2 });
    expect(warnings).toEqual([]);
    for (const test of result.tests) {
      expect(test.attempts[0]?.stdout.join('')).toMatch(/^h\d=\*\*\* h\d=\*\*\*\n$/);
    }
  }, 30_000);

  it('warns when only a worker reaches the cap (the host holds fewer pairs)', async () => {
    // One worker refuses a3; the host saw a1 and a2 only, so the warning comes over IPC.
    const { warnings } = await runCollectingWarnings({
      testDir: dir,
      testMatch: 'a.test.mjs',
      workers: 1,
      forbidOnly: false,
      maxCookiePairs: 2,
    });
    expect(warnings).toHaveLength(1);
  }, 30_000);

  it('keeps 10,000 pairs by default, so a small run neither drops pairs nor warns', async () => {
    const { result, warnings } = await runCollectingWarnings({
      testDir: dir,
      workers: 1,
      forbidOnly: false,
    });
    const a = result.tests.find((t) => t.title === 'registers three');
    expect(a?.attempts[0]?.stdout.join('')).toBe('a1=*** a2=*** a3=***\n');
    expect(warnings).toEqual([]);
  }, 30_000);
});

describe('runTests with secrets that look like routing data', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-run-secret-'));
    await writeFiles(dir, {
      'ok.test.mjs': `import { test } from '${CORE}';\ntest('passes', () => { console.log('stdout fileDone testEnd'); });\n`,
      'bad.test.mjs': `import { test } from '${CORE}';\ntest('fails', () => { throw new Error('testEnd failed'); });\n`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('masks only free text: message types, files, indexes and streams keep working', async () => {
    const result = await runTests({
      testDir: dir,
      workers: 2,
      forbidOnly: false,
      // A path segment, message type names, a stream name and a one-letter secret.
      secrets: [basename(dir), 'testEnd', 'fileDone', 'stdout', 'End', 'e'],
    });
    expect(result.stats).toMatchObject({ total: 2, passed: 1, failed: 1 });
    expect(result.tests.map((t) => t.relativeFile).sort()).toEqual(['bad.test.mjs', 'ok.test.mjs']);
    expect(result.tests.every((t) => t.file.includes(basename(dir)))).toBe(true);
    const fails = result.tests.find((t) => t.title === 'fails');
    expect(fails?.attempts[0]?.errors[0]?.message).toBe('*** failed');
    const passes = result.tests.find((t) => t.title === 'passes');
    expect(passes?.attempts[0]?.stdout.join('')).toBe('*** *** ***\n');
  }, 30_000);

  it('masks the credentials of use.baseUrl and secret-named use.app.env values', async () => {
    await writeFiles(dir, {
      'use/leak.test.mjs': `import { test } from '${CORE}';\ntest('leaks', () => { console.log('base-pw-1234 tok-5678 http://10.0.2.2'); throw new Error('saw base-pw-1234'); });\n`,
    });
    const result = await runTests({
      testDir: dir,
      testMatch: 'use/*.test.mjs',
      workers: 1,
      forbidOnly: false,
      use: {
        baseUrl: 'https://admin:base-pw-1234@shop.test/',
        app: { id: 'x', env: { API_TOKEN: 'tok-5678', API_URL: 'http://10.0.2.2' } },
      },
    });
    const attempt = result.tests[0]?.attempts[0];
    expect(attempt?.stdout.join('')).toBe('*** *** http://10.0.2.2\n');
    expect(attempt?.errors[0]?.message).toBe('saw ***');
  }, 30_000);

  it('masks a secret split across writes, in captured and raw output and the stderr tail', async () => {
    await writeFiles(dir, {
      'split/split.test.mjs': `import { writeSync } from 'node:fs';
import { test } from '${CORE}';
test('captured', () => {
  process.stdout.write('pw: split-');
  process.stdout.write('secret-value\\n');
});
test('raw then crash', () => {
  // fs.writeSync(2) bypasses the captured process.stderr: it reaches the raw pipe.
  writeSync(2, 'leaked: split-se');
  writeSync(2, 'cret-value\\n');
  writeSync(2, 'filler\\n'.repeat(10));
  process.exit(5);
});
`,
    });
    const outputs: string[] = [];
    const result = await runTests({
      testDir: dir,
      testMatch: 'split/*.test.mjs',
      workers: 1,
      forbidOnly: false,
      secrets: ['split-secret-value'],
      reporters: [{ onOutput: (o) => void outputs.push(o.text) }],
    });
    const captured = result.tests.find((t) => t.title === 'captured');
    expect(captured?.attempts[0]?.stdout.join('')).toBe('pw: ***\n');
    const crashed = result.tests.find((t) => t.title === 'raw then crash');
    const message = crashed?.attempts[0]?.errors[0]?.message ?? '';
    expect(message).toContain('exit code 5');
    expect(message).toContain('leaked: ***');
    const everything = JSON.stringify([result, outputs]);
    for (const fragment of ['split-secret', 'secret-value', 'split-se', 'cret-value']) {
      expect(everything).not.toContain(fragment);
    }
  }, 30_000);
});

/** `true` while `pid` runs (a zombie, which a container's PID 1 may never reap, counts as gone). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

const readPid = (file: string) => Number(readFileSync(file, 'utf8'));

/** The resolve hook of worker-entry.ts, for a host script that imports core's sources. */
const HOOKS = `
export async function resolve(specifier, context, next) {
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

describe('runTests process cleanup', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-run-cleanup-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * A test file whose test starts a long-lived grandchild (pid written to `pidFile`)
   * and then does `then`; a worker fixture writes `teardownFile` in its teardown.
   */
  const heldFile = (pidFile: string, teardownFile: string, stdio: string, then: string) => `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { test } from '${CORE}';
const it = test.extend({
  marker: [async (_, use) => { await use(1); writeFileSync(${JSON.stringify(teardownFile)}, 'torn down'); }, { scope: 'worker' }],
});
it('holds', async ({ marker }) => {
  void marker;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ${JSON.stringify(stdio)} });
  // The worker's own pid first, so it is there once the grandchild's is.
  writeFileSync(${JSON.stringify(`${pidFile}.worker`)}, String(process.pid));
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  ${then}
});
`;

  it('does not wait for a grandchild that holds the stdout pipe, and kills it, after a crash or a pass', async () => {
    for (const [name, then] of [
      ['crash', 'process.exit(3);'],
      ['pass', ''],
    ] as const) {
      const pidFile = join(dir, `${name}.pid`);
      await writeFiles(dir, {
        [`stdio-${name}/held.test.mjs`]: heldFile(
          pidFile,
          join(dir, `${name}.td`),
          'inherit',
          then,
        ),
      });
      const started = Date.now();
      const result = await runTests({
        testDir: dir,
        testMatch: `stdio-${name}/*.test.mjs`,
        workers: 1,
      });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(result.tests[0]?.outcome).toBe(name === 'crash' ? 'failed' : 'passed');
      expect(await waitFor(() => !isAlive(readPid(pidFile)), 10_000)).toBe(true);
    }
  }, 60_000);

  it.skipIf(process.platform === 'win32')(
    'stops waiting for stdio a bounded time after exit when an escaped process keeps it open',
    async () => {
      const pidFile = join(dir, 'escaped.pid');
      // An intermediate process starts a new session (detached) that inherits the worker's
      // stdout, then exits: neither the worker nor its process group can reach it.
      const escape = `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true });
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
g.unref();`;
      await writeFiles(dir, {
        'escaped/escaped.test.mjs': `import { spawnSync } from 'node:child_process';
import { test } from '${CORE}';
test('escapes', () => {
  spawnSync(process.execPath, ['-e', ${JSON.stringify(escape)}], { stdio: 'inherit' });
});
`,
      });
      try {
        const started = Date.now();
        const result = await runTests({
          testDir: dir,
          testMatch: 'escaped/*.test.mjs',
          workers: 1,
        });
        expect(result.tests[0]?.outcome).toBe('passed');
        expect(Date.now() - started).toBeLessThan(15_000);
        // Still running: only the bounded wait let the run finish.
        expect(isAlive(readPid(pidFile))).toBe(true);
      } finally {
        try {
          process.kill(readPid(pidFile), 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    },
    30_000,
  );

  it('cancels through an AbortSignal: teardown runs, the grandchild dies, the result says why', async () => {
    const pidFile = join(dir, 'abort.pid');
    const teardownFile = join(dir, 'abort.td');
    await writeFiles(dir, {
      'abort/held.test.mjs': heldFile(
        pidFile,
        teardownFile,
        'ignore',
        'await new Promise(() => {});',
      ),
    });
    const controller = new AbortController();
    const running = runTests({
      testDir: dir,
      testMatch: 'abort/*.test.mjs',
      workers: 1,
      signal: controller.signal,
    });
    expect(await waitFor(() => existsSync(pidFile), 30_000)).toBe(true);
    controller.abort(new Error('user pressed stop'));
    const result = await running;
    expect(result.status).toBe('failed');
    expect(result.errors[0]?.error).toMatchObject({ code: 'cancelled' });
    expect(result.errors[0]?.error.message).toContain(
      'The run was cancelled through its AbortSignal (user pressed stop).',
    );
    expect(result.tests[0]?.attempts[0]?.errors[0]).toMatchObject({ code: 'cancelled' });
    expect(existsSync(teardownFile)).toBe(true);
    expect(await waitFor(() => !isAlive(readPid(pidFile)), 10_000)).toBe(true);
  }, 60_000);

  /**
   * What a host that dies without running any code guarantees differs by platform
   * (runner.md §5, "The host dies or is killed"):
   * - POSIX: the worker survives the host, sees its IPC channel close, runs fixture
   *   teardown, then kills its process group.
   * - Windows: `child.kill()` is TerminateProcess for every signal, and libuv puts each
   *   non-detached child in a job object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so the
   *   OS kills the worker and everything it started together with the host. Nothing
   *   survives (asserted below), but no teardown code can run either.
   */
  const teardownAfterHostDeath = process.platform !== 'win32';

  it.each([['SIGKILL'], ['SIGTERM']] as const)(
    'cleans up when the host process gets %s: workers and grandchildren die, teardown runs where the OS allows',
    async (signal) => {
      const pidFile = join(dir, `host-${signal}.pid`);
      const teardownFile = join(dir, `host-${signal}.td`);
      const hostScript = join(dir, `host-${signal}.mjs`);
      await writeFiles(dir, {
        [`host-${signal}/held.test.mjs`]: heldFile(
          pidFile,
          teardownFile,
          'ignore',
          'await new Promise(() => {});',
        ),
        [`host-${signal}.mjs`]: `import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(HOOKS)}));
const { runTests } = await import(${JSON.stringify(CORE)});
await runTests({ testDir: ${JSON.stringify(dir)}, testMatch: 'host-${signal}/*.test.mjs', workers: 1 });
`,
      });
      const host = spawn(process.execPath, [...workerExecArgv([], []), hostScript], {
        stdio: 'ignore',
      });
      const exited = new Promise<void>((r) => host.once('exit', () => r()));
      try {
        expect(await waitFor(() => existsSync(pidFile), 30_000)).toBe(true);
        host.kill(signal);
        await exited;
        expect(await waitFor(() => !isAlive(readPid(pidFile)), 15_000)).toBe(true);
        expect(await waitFor(() => !isAlive(readPid(`${pidFile}.worker`)), 15_000)).toBe(true);
        if (teardownAfterHostDeath) {
          expect(existsSync(teardownFile)).toBe(true);
        }
      } finally {
        host.kill('SIGKILL');
      }
    },
    60_000,
  );
});

describe('runTests options', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-run-opts-'));
    await writeFiles(dir, {
      'a.test.mjs': `import { test } from '${CORE}';\ntest('a', () => {});\n`,
      'b.test.mjs': `import { test } from '${CORE}';\ntest.only('b', () => {});\ntest('b2', () => {});\n`,
      'c.test.mjs': `import { test } from '${CORE}';\ntest('c', () => {});\n`,
      'broken/x.test.mjs': `this is not javascript`,
      'hang/spin.test.mjs': `import { test } from '${CORE}';
test('spins', () => { for (;;) { /* never yields */ } });
test('after', () => {});
`,
      'hang/before-all.test.mjs': `import { test } from '${CORE}';
test.beforeAll(() => { for (;;) { /* never yields */ } });
test('first', () => {});
test('second', () => {});
`,
      'hang/top-level.test.mjs': `import { test } from '${CORE}';
test('declared', () => {});
for (;;) { /* never yields */ }
`,
      'crash/before-all.test.mjs': `import { test } from '${CORE}';
test.beforeAll(() => process.exit(4));
test('needs setup', () => {});
`,
      'grep/tags.test.mjs': `import { test } from '${CORE}';
test.describe('cart @smoke', () => {
  test.beforeAll(() => console.log('cart beforeAll ran'));
  test('adds an item', () => {});
});
test.describe('checkout', () => {
  test.beforeAll(() => { throw new Error('a hook of a describe without matching tests must not run'); });
  test('pays', () => {});
});
test('refunds @smoke', () => {});
`,
      'grep-only/focus.test.mjs': `import { test } from '${CORE}';
test.only('focused, untagged', () => {});
test('kept @smoke', () => {});
`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const ignoreExtras = ['broken/**', 'hang/**', 'crash/**', 'grep/**', 'grep-only/**'];

  it('runs one shard of the files, and applies only per file', async () => {
    const result = await runTests({
      testDir: dir,
      testIgnore: ignoreExtras,
      shard: { current: 2, total: 2 },
      workers: 1,
      forbidOnly: false,
    });
    expect(result.files.map((f) => f.slice(dir.length + 1))).toEqual(['b.test.mjs']);
    expect(result.tests.map((t) => `${t.title} ${t.outcome}`)).toEqual(['b passed', 'b2 skipped']);
    expect(result.status).toBe('passed');
    expect(result.shard).toEqual({ current: 2, total: 2 });
  }, 30_000);

  it('turns only into a run error with forbidOnly', async () => {
    const result = await runTests({ testDir: dir, testMatch: 'b.test.mjs', forbidOnly: true });
    expect(result.status).toBe('failed');
    expect(result.errors[0]?.error.message).toMatch(
      /^b\.test\.mjs uses test\.only or test\.describe\.only \(line 2\), but forbidOnly is set\./,
    );
  }, 30_000);

  it('reports a file that cannot be loaded as a run error', async () => {
    const result = await runTests({ testDir: dir, testMatch: 'broken/*.test.mjs' });
    expect(result.status).toBe('failed');
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ relativeFile: 'broken/x.test.mjs' });
    expect(result.errors[0]?.error.message).toMatch(/^Could not load the test file: /);
  }, 30_000);

  it('kills a worker whose test, beforeAll hook or top-level code blocks the event loop', async () => {
    const result = await runTests({
      testDir: dir,
      testMatch: 'hang/*.test.mjs',
      workers: 3,
      // Start-up has its own bound (a slow Windows runner may need seconds to load core
      // before the first heartbeat), and the blocking code below never yields at all, so
      // nothing but a real block can outlast 4 s: no race between start-up and the bound.
      workerWatchdogMs: 4_000,
    });
    const message = (title: string) =>
      result.tests.find((t) => t.title === title)?.attempts[0]?.errors[0]?.message ?? '';
    expect(message('spins')).toMatch(
      /^The worker process was killed after \d+(\.\d)?s without an answer: its event loop was blocked/,
    );
    // The test after the blocked one still runs, in a replacement worker.
    expect(result.tests.find((t) => t.title === 'after')?.outcome).toBe('passed');
    // A blocked beforeAll: no attempt was recorded, so the tests are not resumed again.
    expect(message('first')).toMatch(/^Not run: the worker running this file was killed after/);
    expect(message('second')).toContain('in a beforeAll/afterAll hook or a worker fixture');
    const topLevel = result.errors.find((e) => e.relativeFile === 'hang/top-level.test.mjs');
    expect(topLevel?.error.message).toMatch(
      /^The worker process was killed after .* while loading this file\./,
    );
  }, 30_000);

  it('does not resume a file whose worker dies before any test ran', async () => {
    const result = await runTests({ testDir: dir, testMatch: 'crash/*.test.mjs', retries: 2 });
    const [needsSetup] = result.tests;
    expect(needsSetup?.attempts).toHaveLength(1);
    expect(needsSetup?.attempts[0]?.errors[0]?.message).toContain(
      'Not run: the worker running this file exited unexpectedly (exit code 4)',
    );
  }, 30_000);

  it('keeps only files whose path contains a file filter, before sharding', async () => {
    const result = await runTests({
      testDir: dir,
      testIgnore: ignoreExtras,
      fileFilters: ['c.test', `${dir.replace(/\\/g, '/')}/a.`],
      workers: 1,
    });
    expect(result.files.map((f) => f.slice(dir.length + 1))).toEqual(['a.test.mjs', 'c.test.mjs']);
    expect(result.status).toBe('passed');

    const none = await runTests({ testDir: dir, testIgnore: ignoreExtras, fileFilters: ['zzz'] });
    expect(none.status).toBe('failed');
    expect(none.errors[0]?.error.message).toBe(
      `No test files match the filter "zzz": 3 test file(s) were found in ${dir}, but none has a path that contains a filter. Check the spelling, or run without filters to see every file.`,
    );
  }, 30_000);

  it('runs only tests whose title path matches grep, and no hooks of describes without one', async () => {
    const outputs: string[] = [];
    const result = await runTests({
      testDir: dir,
      testMatch: 'grep/*.test.mjs',
      grep: /@smoke/g,
      reporters: [{ onOutput: (o) => void outputs.push(o.text) }],
    });
    expect(result.tests.map((t) => `${t.titlePath.join(' ')} ${t.outcome}`)).toEqual([
      'cart @smoke adds an item passed',
      'refunds @smoke passed',
    ]);
    expect(result.stats.total).toBe(2);
    expect(result.status).toBe('passed');
    expect(outputs.join('')).toContain('cart beforeAll ran');

    const strings = await runTests({ testDir: dir, testMatch: 'grep/*.test.mjs', grep: 'pays$' });
    expect(strings.tests.map((t) => t.title)).toEqual(['pays']);
    // Its describe's beforeAll throws, so the one matching test fails through it.
    expect(strings.status).toBe('failed');
  }, 30_000);

  it('focuses only among the tests grep kept, so a filtered-out test.only cannot skip them', async () => {
    const result = await runTests({
      testDir: dir,
      testMatch: 'grep-only/*.test.mjs',
      grep: '@smoke',
      forbidOnly: false,
    });
    expect(result.tests.map((t) => `${t.title} ${t.outcome}`)).toEqual(['kept @smoke passed']);
    // forbidOnly still sees the test.only that grep left out.
    const forbidden = await runTests({
      testDir: dir,
      testMatch: 'grep-only/*.test.mjs',
      grep: '@smoke',
      forbidOnly: true,
    });
    expect(forbidden.status).toBe('failed');
  }, 30_000);

  it('does not fail a shard whose files hold no grep match', async () => {
    // grep/tags.test.mjs has @smoke tests; the shard of the other file has none.
    const result = await runTests({
      testDir: dir,
      testMatch: ['grep/*.test.mjs', 'a.test.mjs'],
      grep: '@smoke',
      shard: { current: 1, total: 2 },
    });
    expect(result.files.map((f) => f.slice(dir.length + 1))).toEqual(['a.test.mjs']);
    expect(result.tests).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.status).toBe('passed');
  }, 30_000);

  it('fails the run when grep matches no test', async () => {
    const result = await runTests({ testDir: dir, testMatch: 'grep/*.test.mjs', grep: 'nothing' });
    expect(result.status).toBe('failed');
    expect(result.tests).toEqual([]);
    expect(result.errors[0]?.error.message).toMatch(
      /^No tests match grep \/nothing\/ in 1 file\(s\)\. grep is matched against the describe titles/,
    );
  }, 30_000);

  it('fails the run when no file matches, naming the directory and patterns', async () => {
    const result = await runTests({ testDir: dir, testMatch: '**/*.nothing.ts' });
    expect(result.status).toBe('failed');
    expect(result.errors[0]?.error.message).toBe(
      `No test files found in ${dir} matching **/*.nothing.ts (ignoring **/node_modules/**). Check testDir and testMatch.`,
    );
  });

  it.each([
    [{ workers: 0 }, 'runTests() option "workers" must be a whole number >= 1, but got 0.'],
    [{ retries: 1.5 }, 'runTests() option "retries" must be a whole number >= 0, but got 1.5.'],
    [{ timeoutMs: -1 }, 'timeoutMs must be a finite number of milliseconds >= 0, but got -1.'],
    [{ shard: { current: 3, total: 2 } }, 'shard.current cannot be more than shard.total'],
    [{ workerWatchdogMs: -5 }, 'workerWatchdogMs must be a finite number'],
    [
      { maxCookiePairs: 0 },
      'runTests() option "maxCookiePairs" must be a whole number >= 1, but got 0. For example maxCookiePairs: 50_000',
    ],
    [{ grep: '(' }, 'runTests() option "grep" is not a valid regular expression'],
    [
      { fileFilters: [''] },
      'runTests() option "fileFilters" must be an array of non-empty strings',
    ],
    [{ use: { headless: 'yes' } }, 'use.headless must be true or false, but got "yes".'],
    [{ use: { hook: () => 1 } }, 'use.hook must be plain data'],
    [
      { use: { app: { id: 'x', envs: {} } } },
      'use.app.envs is not a key of app. Did you mean "env"?',
    ],
  ] as const)('rejects invalid options %o', async (options, message) => {
    // Cast: some cases are invalid on purpose, as from a JavaScript config.
    await expect(runTests({ testDir: dir, ...(options as RunConfig) })).rejects.toThrow(message);
  });

  it('checks use against the options schema of its platform before starting workers (launch.md §9.4)', async () => {
    const restore = registerDriver('schema-web', {
      name: '@acme/schema-web',
      platforms: ['web'],
      options: { executablePath: 'string' },
      launch: () => Promise.reject(new Error('the host never launches')),
    });
    try {
      await expect(
        runTests({ testDir: dir, use: { platform: 'schema-web', headles: true } }),
      ).rejects.toThrow(
        'use.headles is not an option of platform "schema-web" (@acme/schema-web). Did you mean "headless"?',
      );
      await expect(
        runTests({ testDir: dir, use: { platform: 'schema-web', executablePath: 1 } }),
      ).rejects.toThrow('use.executablePath must be a string, but got a whole number.');
      // Errors say the host checked against its own registration, and what to do about a plugin.
      await expect(
        runTests({ testDir: dir, use: { platform: 'schema-web', headles: true } }),
      ).rejects.toThrow(
        'If a plugin registers "schema-web" in test files only, register it in prism.config.ts too.',
      );
      // A key that is not a near miss may belong to a driver a test file registers for the
      // platform (a Firefox plugin replacing web): the host leaves it to launch() in the worker.
      const result = await runTests({
        testDir: dir,
        testMatch: '**/*.nothing.ts',
        use: { platform: 'schema-web', firefoxPrefs: { 'dom.webnotifications.enabled': false } },
      });
      expect(result.errors[0]?.error.message).toMatch(/^No test files found/);
    } finally {
      restore();
    }
    // A platform the host cannot resolve (registered only in test files) is left to launch() in the worker.
    const result = await runTests({
      testDir: dir,
      testMatch: '**/*.nothing.ts',
      use: { platform: 'only-in-tests', anything: 1 },
    });
    expect(result.errors[0]?.error.message).toMatch(/^No test files found/);
  });

  it('fails up front when the use platform’s driver package has an invalid options schema', async () => {
    const restore = registerDriver('bad-schema', {
      packageName: '@acme/bad-schema',
      exportName: 'driver',
      importModule: () =>
        Promise.resolve({
          driver: {
            name: '@acme/bad-schema',
            platforms: ['web'],
            options: { size: 'float' },
            launch: () => Promise.reject(new Error('the host never launches')),
          },
        }),
    });
    try {
      await expect(
        runTests({ testDir: dir, use: { platform: 'bad-schema' } }),
      ).rejects.toMatchObject({
        code: 'invalid-request',
        message: expect.stringContaining(
          'The driver @acme/bad-schema declares invalid launch options: "size" has an unknown type "float"',
        ),
      });
    } finally {
      restore();
    }
    // A driver package that is not installed is still left to launch() in the worker.
    const restoreMissing = registerDriver('not-installed', {
      packageName: '@acme/not-installed',
      exportName: 'driver',
    });
    try {
      const result = await runTests({
        testDir: dir,
        testMatch: '**/*.nothing.ts',
        use: { platform: 'not-installed', anything: 1 },
      });
      expect(result.errors[0]?.error.message).toMatch(/^No test files found/);
    } finally {
      restoreMissing();
    }
  });
});

describe('workerExecArgv', () => {
  it('keeps the host flags, drops inspector flags and adds type stripping on old Node', () => {
    expect(
      workerExecArgv(
        [
          '--import',
          './register.mjs',
          '--inspect-brk=9229',
          '--conditions=dev',
          '--inspect-port',
          '9230',
        ],
        ['--max-old-space-size=4096'],
        '22.12.0',
      ),
    ).toEqual([
      '--experimental-strip-types',
      '--import',
      './register.mjs',
      '--conditions=dev',
      '--max-old-space-size=4096',
    ]);
  });

  it('drops flags that only describe how the host started (eval, REPL, test runner, watch)', () => {
    expect(
      workerExecArgv(
        [
          '-e',
          'runTests()',
          '--no-warnings',
          '--print=1',
          '--test',
          '--test-reporter=spec',
          '--watch-path',
          'src',
          '--env-file=.env',
        ],
        [],
        '24.0.0',
      ),
    ).toEqual(['--no-warnings', '--env-file=.env']);
  });

  it('adds nothing on Node versions that strip types by default', () => {
    expect(workerExecArgv([], [], '22.18.0')).toEqual([]);
    expect(workerExecArgv([], [], '24.1.0')).toEqual([]);
  });

  it('keeps the host decision when it already set type stripping either way', () => {
    expect(workerExecArgv(['--experimental-strip-types'], [], '22.12.0')).toEqual([
      '--experimental-strip-types',
    ]);
    expect(workerExecArgv(['--no-experimental-strip-types'], [], '22.12.0')).toEqual([
      '--no-experimental-strip-types',
    ]);
  });
});
