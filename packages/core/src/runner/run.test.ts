import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runTests } from './run.js';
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

/** A file with two tests that take a while, so both workers get files. */
const slowFile = (name: string) => `
import { test } from '${CORE}';
import { server } from './fixtures.js';

const it = test.extend(server);

it.describe('${name}', () => {
  it('one', async ({ server }) => {
    if (server.setups !== 1) throw new Error('worker fixture set up ' + server.setups + ' times');
    console.log('${name} pid=' + process.pid);
    await new Promise((r) => setTimeout(r, 150));
  });
  it('two', async ({ server }, testInfo) => {
    if (server.workerIndex !== testInfo.workerIndex) throw new Error('wrong worker');
    await new Promise((r) => setTimeout(r, 150));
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
test('never runs', () => {});
`,
  'c-slow.test.ts': slowFile('c'),
  'd-mixed.test.ts': `
import { PrismAssertionError, act, test } from '${CORE}';

let calls = 0;
test('flaky', () => {
  calls++;
  if (calls === 1) throw new Error('first attempt fails');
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
      workers: 2,
      retries: 1,
      timeoutMs: 10_000,
      reporters: [recorder],
    });
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const byTitle = (title: string): TestCaseResult => {
    const found = result.tests.find((t) => t.title === title);
    if (found === undefined) throw new Error(`no test ${title}`);
    return found;
  };

  it('runs every matching file, in two worker processes, and fails the run', () => {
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
    expect(slow.every((t) => t.outcome === 'passed')).toBe(true);
    const pids = new Set(outputs.flatMap((o) => /pid=(\d+)/.exec(o)?.[1] ?? []));
    expect(pids.size).toBeGreaterThanOrEqual(2);
  });

  it('reports a flaky test, an assertion with expected/actual, and a skipped test', () => {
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
    expect(result.stats).toMatchObject({ passed: 6, flaky: 1, skipped: 1 });
  });

  it('records call sites and relative IDs', () => {
    const asserts = byTitle('asserts');
    expect(asserts.id).toBe('d-mixed.test.ts#1');
    expect(asserts.relativeFile).toBe('d-mixed.test.ts');
    expect(asserts.location).toMatchObject({ file: asserts.file, line: 10 });
  });

  it('fails the test whose worker exited, marks the rest of its file not run, and carries on', () => {
    const exited = byTitle('exits the process');
    expect(exited.outcome).toBe('failed');
    expect(exited.attempts[0]?.errors[0]?.message).toContain(
      'The worker process exited unexpectedly (exit code 3) while this test was running',
    );
    expect(exited.attempts[0]?.stderr.join('')).toContain('about to exit');
    expect(byTitle('never runs').attempts[0]?.errors[0]?.message).toContain(
      'Not run: the worker running this file exited unexpectedly',
    );
    // Files after the crash still ran, in a replacement worker.
    expect(result.tests.filter((t) => t.relativeFile === 'e-slow.test.ts')).toHaveLength(2);
    const workers = new Set(result.tests.flatMap((t) => t.attempts.map((a) => a.workerIndex)));
    expect(workers.size).toBeGreaterThanOrEqual(3);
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

describe('runTests options', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-run-opts-'));
    await writeFiles(dir, {
      'a.test.mjs': `import { test } from '${CORE}';\ntest('a', () => {});\n`,
      'b.test.mjs': `import { test } from '${CORE}';\ntest.only('b', () => {});\ntest('b2', () => {});\n`,
      'c.test.mjs': `import { test } from '${CORE}';\ntest('c', () => {});\n`,
      'broken/x.test.mjs': `this is not javascript`,
    });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('runs one shard of the files, and applies only per file', async () => {
    const result = await runTests({
      testDir: dir,
      testIgnore: ['broken/**', 'spin/**'],
      shard: { current: 2, total: 2 },
      workers: 1,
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

  it('kills a worker whose test blocks the event loop, after twice the timeout plus 5 s', async () => {
    await writeFiles(dir, {
      'spin/spin.test.mjs': `import { test } from '${CORE}';
test('spins', { timeoutMs: 50 }, () => { for (;;) { /* never yields */ } });
test('after', () => {});
`,
    });
    const result = await runTests({ testDir: dir, testMatch: 'spin/*.test.mjs' });
    const [spins, after] = result.tests;
    expect(spins?.attempts[0]?.errors[0]?.message).toMatch(
      /^The worker process was killed after 5\.1s without an answer: the test blocked the worker's event loop/,
    );
    expect(after?.attempts[0]?.errors[0]?.message).toContain('Not run');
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
  ] as const)('rejects invalid options %o', async (options, message) => {
    await expect(runTests({ testDir: dir, ...options })).rejects.toThrow(message);
  });
});
