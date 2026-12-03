import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runTests, workerExecArgv } from './run.js';
import type { Reporter, RunResult, TestCaseResult } from './types.js';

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
  console.error('about to exit');
  process.exit(3);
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
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const ignoreExtras = ['broken/**', 'hang/**', 'crash/**'];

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
      workerWatchdogMs: 1_500,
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
  ] as const)('rejects invalid options %o', async (options, message) => {
    await expect(runTests({ testDir: dir, ...options })).rejects.toThrow(message);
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
