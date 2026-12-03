import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { getAutoWaitDefaults } from '../wait/config.js';
import { collectFile, test } from './collect.js';
import { runFile } from './execute.js';
import { FixturePool } from './fixtures.js';
import type { AttemptReport, WorkerMessage } from './messages.js';
import type { TestInfo } from './types.js';

// This file, so call sites (line numbers) are found as in a real test file.
const FILE = fileURLToPath(import.meta.url);

/** Collects `define` as a test file and runs it in this process, like one worker would. */
async function runInline(
  define: () => void,
  options: { timeoutMs?: number; retries?: number; workerPool?: FixturePool } = {},
) {
  const { root, tests } = await collectFile(FILE, define);
  const messages: WorkerMessage[] = [];
  const workerPool = options.workerPool ?? new FixturePool('worker', { workerIndex: 0 });
  await runFile(
    FILE,
    root,
    tests,
    {
      workerInfo: { workerIndex: 0 },
      workerPool,
      timeoutMs: options.timeoutMs ?? 5_000,
      retries: options.retries ?? 0,
      emit: (m) => messages.push(m),
    },
    {},
  );
  const titles = new Map(tests.map((t) => [t.index, t.title]));
  const attempts = (title: string): AttemptReport[] =>
    messages.flatMap((m) =>
      m.type === 'testEnd' && titles.get(m.index) === title ? [m.result] : [],
    );
  const statuses = (title: string) => attempts(title).map((a) => a.status);
  const errors = messages.flatMap((m) => (m.type === 'error' ? [m.error] : []));
  const collected = messages.find((m) => m.type === 'fileCollected');
  return { messages, attempts, statuses, errors, collected, workerPool };
}

describe('collection', () => {
  it('records titles, describe paths, declaration order and settings', async () => {
    const { collected } = await runInline(() => {
      test('top', () => undefined);
      test.describe('cart', { retries: 2, timeoutMs: 1_000 }, () => {
        test('adds', () => undefined);
        test.describe('empty', () => {
          test('shows a hint', { timeoutMs: 50 }, () => undefined);
        });
      });
    });
    expect(collected).toMatchObject({
      type: 'fileCollected',
      hasOnly: false,
      tests: [
        { index: 0, title: 'top', titlePath: ['top'], retries: 0, timeoutMs: 5_000 },
        { index: 1, title: 'adds', titlePath: ['cart', 'adds'], retries: 2, timeoutMs: 1_000 },
        {
          index: 2,
          titlePath: ['cart', 'empty', 'shows a hint'],
          retries: 2,
          timeoutMs: 50,
        },
      ],
    });
  });

  it('throws a helpful error when test() is called outside a file being collected', () => {
    expect(() => test('stray', () => undefined)).toThrow(
      'outside a test file that the Prism runner is loading',
    );
  });

  it('throws when tests are declared while tests run', async () => {
    const { statuses, attempts } = await runInline(() => {
      test('declares inside', () => {
        test('nested', () => undefined);
      });
    });
    expect(statuses('declares inside')).toEqual(['failed']);
    expect(attempts('declares inside')[0]?.errors[0]?.message).toContain(
      'while tests were already running',
    );
  });

  it('rejects an async describe body and a missing function', async () => {
    await expect(
      collectFile(FILE, () => {
        test.describe('async', (async () => undefined) as unknown as () => void);
      }),
    ).rejects.toThrow('got an async function');
    await expect(
      collectFile(FILE, () => {
        (test as unknown as (t: string) => void)('no body');
      }),
    ).rejects.toThrow('needs a function');
  });
});

describe('hooks', () => {
  it('runs hooks in Playwright order around each test, outer to inner and back', async () => {
    const log: string[] = [];
    await runInline(() => {
      test.beforeAll(() => void log.push('beforeAll'));
      test.afterAll(() => void log.push('afterAll'));
      test.beforeEach(() => void log.push('beforeEach outer'));
      test.afterEach(() => void log.push('afterEach outer'));
      test.describe('group', () => {
        test.beforeAll(() => void log.push('beforeAll group'));
        test.afterAll(() => void log.push('afterAll group'));
        test.beforeEach(() => void log.push('beforeEach inner'));
        test.afterEach(() => void log.push('afterEach inner'));
        test('one', () => void log.push('one'));
        test('two', () => void log.push('two'));
      });
    });
    expect(log).toEqual([
      'beforeAll',
      'beforeAll group',
      'beforeEach outer',
      'beforeEach inner',
      'one',
      'afterEach inner',
      'afterEach outer',
      'beforeEach outer',
      'beforeEach inner',
      'two',
      'afterEach inner',
      'afterEach outer',
      'afterAll group',
      'afterAll',
    ]);
  });

  it('runs afterEach after a failing test and reports every error, main error first', async () => {
    const log: string[] = [];
    const { statuses, attempts } = await runInline(() => {
      test.afterEach(() => {
        log.push('afterEach');
        throw new Error('afterEach broke too');
      });
      test('fails', () => {
        throw new Error('body broke');
      });
    });
    expect(log).toEqual(['afterEach']);
    expect(statuses('fails')).toEqual(['failed']);
    expect(attempts('fails')[0]?.errors.map((e) => e.message)).toEqual([
      'body broke',
      'afterEach broke too',
    ]);
  });

  it('fails every test of a describe whose beforeAll failed, still runs afterAll, no retries', async () => {
    const log: string[] = [];
    const { statuses, attempts } = await runInline(
      () => {
        test.describe('db', () => {
          test.beforeAll(() => {
            throw new Error('cannot connect');
          });
          test.afterAll(() => void log.push('afterAll'));
          test('a', () => void log.push('a'));
          test('b', () => void log.push('b'));
        });
        test('outside', () => void log.push('outside'));
      },
      { retries: 3 },
    );
    expect(statuses('a')).toEqual(['failed']);
    expect(statuses('b')).toEqual(['failed']);
    expect(attempts('a')[0]?.errors[0]?.message).toBe(
      'A beforeAll hook of describe "db" failed, so this test did not run: cannot connect',
    );
    expect(statuses('outside')).toEqual(['passed']);
    expect(log).toEqual(['afterAll', 'outside']);
  });

  it('reports a failing afterAll hook as a run error', async () => {
    const { errors, statuses } = await runInline(() => {
      test.afterAll(() => {
        throw new Error('cleanup failed');
      });
      test('a', () => undefined);
    });
    expect(statuses('a')).toEqual(['passed']);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(
      /^An afterAll hook of the file( \(line \d+\))? failed: cleanup failed$/,
    );
  });

  it('runs no hooks for a describe whose tests are all skipped', async () => {
    const log: string[] = [];
    const { statuses } = await runInline(() => {
      test.describe.skip('later', () => {
        test.beforeAll(() => void log.push('beforeAll'));
        test.beforeEach(() => void log.push('beforeEach'));
        test('a', () => void log.push('a'));
      });
    });
    expect(statuses('a')).toEqual(['skipped']);
    expect(log).toEqual([]);
  });

  it('times out a hanging beforeAll hook with its describe timeout', async () => {
    const { statuses, attempts } = await runInline(() => {
      test.describe('slow', { timeoutMs: 20 }, () => {
        test.beforeAll(() => new Promise<void>(() => undefined));
        test('a', () => undefined);
      });
    });
    expect(statuses('a')).toEqual(['failed']);
    expect(attempts('a')[0]?.errors[0]).toMatchObject({ code: 'timeout' });
    expect(attempts('a')[0]?.errors[0]?.message).toContain('The beforeAll hook');
  });
});

describe('skip and only', () => {
  it('skips test.skip and describe.skip and reports them as skipped', async () => {
    const ran: string[] = [];
    const { statuses, messages } = await runInline(() => {
      test.skip('skipped', () => void ran.push('skipped'));
      test.describe.skip('group', () => {
        test('inside', () => void ran.push('inside'));
      });
      test('runs', () => void ran.push('runs'));
    });
    expect(ran).toEqual(['runs']);
    expect(statuses('skipped')).toEqual(['skipped']);
    expect(statuses('inside')).toEqual(['skipped']);
    // Skipped tests get no testBegin.
    expect(messages.filter((m) => m.type === 'testBegin')).toHaveLength(1);
  });

  it('runs only focused tests of a file when it uses only', async () => {
    const ran: string[] = [];
    const { statuses, collected } = await runInline(() => {
      test('normal', () => void ran.push('normal'));
      test.only('focused', () => void ran.push('focused'));
      test.describe.only('focused group', () => {
        test('in group', () => void ran.push('in group'));
        test.skip('skipped in group', () => void ran.push('skipped in group'));
      });
    });
    expect(ran).toEqual(['focused', 'in group']);
    expect(statuses('normal')).toEqual(['skipped']);
    expect(statuses('skipped in group')).toEqual(['skipped']);
    expect(collected).toMatchObject({ hasOnly: true });
  });
});

describe('retries', () => {
  it('retries a failing test and reports a pass after failures as flaky attempts', async () => {
    let calls = 0;
    const { statuses, attempts } = await runInline(
      () => {
        test('flaky', (_, info) => {
          calls++;
          if (info.retry < 2) throw new Error(`attempt ${info.retry} failed`);
        });
      },
      { retries: 3 },
    );
    expect(calls).toBe(3);
    expect(statuses('flaky')).toEqual(['failed', 'failed', 'passed']);
    expect(attempts('flaky').map((a) => a.attempt)).toEqual([0, 1, 2]);
  });

  it('stops after retries + 1 attempts, and test details override the config', async () => {
    const { statuses } = await runInline(
      () => {
        test('always fails', () => {
          throw new Error('no');
        });
        test.describe('group', { retries: 0 }, () => {
          test('no retries', () => {
            throw new Error('no');
          });
          test('one retry', { retries: 1 }, () => {
            throw new Error('no');
          });
        });
      },
      { retries: 2 },
    );
    expect(statuses('always fails')).toEqual(['failed', 'failed', 'failed']);
    expect(statuses('no retries')).toEqual(['failed']);
    expect(statuses('one retry')).toEqual(['failed', 'failed']);
  });

  it('reruns beforeEach and gives fresh test fixtures on each attempt, but not beforeAll', async () => {
    const log: string[] = [];
    let made = 0;
    const it2 = test.extend<{ item: number }>({
      item: async (_, use) => {
        made++;
        await use(made);
      },
    });
    await runInline(
      () => {
        it2.beforeAll(() => void log.push('beforeAll'));
        it2.beforeEach(() => void log.push('beforeEach'));
        it2('uses item', ({ item }, info) => {
          log.push(`item ${item}`);
          if (info.retry === 0) throw new Error('first');
        });
      },
      { retries: 1 },
    );
    expect(log).toEqual(['beforeAll', 'beforeEach', 'item 1', 'beforeEach', 'item 2']);
  });

  it('rejects invalid retries and timeouts in details with a clear message', async () => {
    const { statuses, attempts } = await runInline(() => {
      test('bad', { retries: -1 }, () => undefined);
    });
    expect(statuses('bad')).toEqual(['failed']);
    expect(attempts('bad')[0]?.errors[0]?.message).toContain(
      'retries must be a whole number >= 0, but got -1',
    );
  });
});

describe('timeouts', () => {
  it('times out a hanging test, aborts testInfo.signal, and still runs afterEach and teardown', async () => {
    let signal: AbortSignal | undefined;
    const log: string[] = [];
    const it2 = test.extend<{ res: string }>({
      res: async (_, use) => {
        await use('r');
        log.push('teardown');
      },
    });
    const { statuses, attempts } = await runInline(() => {
      it2.afterEach(() => void log.push('afterEach'));
      it2('hangs', { timeoutMs: 20 }, ({ res }, info) => {
        log.push(res);
        signal = info.signal;
        return new Promise<void>(() => undefined);
      });
    });
    expect(statuses('hangs')).toEqual(['timedOut']);
    const error = attempts('hangs')[0]?.errors[0];
    expect(error).toMatchObject({ code: 'timeout', retryable: false });
    expect(error?.message).toContain(
      'Test "hangs" timed out after 20ms while running the test body',
    );
    expect(signal?.aborted).toBe(true);
    expect(log).toEqual(['r', 'afterEach', 'teardown']);
  });

  it('names the step that was running when a beforeEach hook hangs', async () => {
    const { attempts } = await runInline(
      () => {
        test.beforeEach(() => new Promise<void>(() => undefined));
        test('never starts', () => undefined);
      },
      { timeoutMs: 20 },
    );
    expect(attempts('never starts')[0]?.errors[0]?.message).toMatch(
      /while running a beforeEach hook( \(line \d+\))?\./,
    );
  });

  it('treats timeoutMs 0 as no limit', async () => {
    const { statuses } = await runInline(
      () => {
        test('slowish', () => new Promise<void>((r) => setTimeout(r, 30)));
      },
      { timeoutMs: 0 },
    );
    expect(statuses('slowish')).toEqual(['passed']);
  });

  it('applies per-test auto-wait timeouts during the test only', async () => {
    const before = getAutoWaitDefaults();
    let during: unknown;
    await runInline(() => {
      test('custom', { actionTimeoutMs: 1_234, expectTimeoutMs: 567 }, () => {
        during = getAutoWaitDefaults();
      });
    });
    expect(during).toEqual({ actionTimeoutMs: 1_234, expectTimeoutMs: 567 });
    expect(getAutoWaitDefaults()).toEqual(before);
  });
});

describe('fixtures', () => {
  it('sets up only the fixtures a test destructures, with dependencies, and tears down in reverse', async () => {
    const log: string[] = [];
    const it2 = test.extend<{ a: string; b: string; unused: string }>({
      a: async (_, use) => {
        log.push('setup a');
        await use('A');
        log.push('teardown a');
      },
      b: async ({ a }, use) => {
        log.push('setup b');
        await use(`${a}B`);
        log.push('teardown b');
      },
      unused: async (_, use) => {
        log.push('setup unused');
        await use('U');
      },
    });
    await runInline(() => {
      it2('uses b', ({ b }) => void log.push(`body ${b}`));
    });
    expect(log).toEqual(['setup a', 'setup b', 'body AB', 'teardown b', 'teardown a']);
  });

  it('shares worker fixtures across tests and files until the worker stops', async () => {
    const log: string[] = [];
    const it2 = test.extend<{ perTest: number }, { server: string }>({
      server: [
        async (_, use, info) => {
          log.push(`start server ${info.workerIndex}`);
          await use('srv');
          log.push('stop server');
        },
        { scope: 'worker' },
      ],
      perTest: async ({ server }, use) => {
        log.push(`perTest from ${server}`);
        await use(1);
      },
    });
    const workerPool = new FixturePool('worker', { workerIndex: 0 });
    const define = () => {
      it2.beforeAll(({ server }) => void log.push(`beforeAll ${server}`));
      it2('one', ({ perTest }) => void log.push(`one ${perTest}`));
      it2('two', ({ server }) => void log.push(`two ${server}`));
    };
    await runInline(define, { workerPool });
    await runInline(define, { workerPool });
    expect(log.filter((l) => l.startsWith('start'))).toEqual(['start server 0']);
    expect(log).not.toContain('stop server');
    expect(await workerPool.teardown()).toEqual([]);
    expect(log[log.length - 1]).toBe('stop server');
  });

  it('runs auto fixtures without being asked, and supports constant values', async () => {
    const log: string[] = [];
    const it2 = test.extend<{ auto: undefined; baseUrl: string }>({
      auto: [
        async (_, use) => {
          log.push('auto');
          await use(undefined);
        },
        { auto: true },
      ],
      baseUrl: 'http://localhost:3000',
    });
    await runInline(() => {
      it2('plain', ({ baseUrl }) => void log.push(baseUrl));
    });
    expect(log).toEqual(['auto', 'http://localhost:3000']);
  });

  it('lets beforeEach hooks use test fixtures and shares the instance with the test', async () => {
    const it2 = test.extend<{ cart: string[] }>({ cart: async (_, use) => use([]) });
    let seen: string[] | undefined;
    await runInline(() => {
      it2.beforeEach(({ cart }) => void cart.push('from hook'));
      it2('reads', ({ cart }) => {
        seen = [...cart];
      });
    });
    expect(seen).toEqual(['from hook']);
  });

  it('explains reading a fixture that was not destructured', async () => {
    const it2 = test.extend<{ db: string }>({ db: 'x' });
    const { attempts } = await runInline(() => {
      it2('reads from the object', (fixtures) => {
        void fixtures.db;
      });
    });
    expect(attempts('reads from the object')[0]?.errors[0]?.message).toContain(
      'Fixture "db" was not set up for test "reads from the object"',
    );
  });

  it('refuses a test fixture in a worker fixture or beforeAll, and detects cycles', async () => {
    const workerUsesTest = test.extend<{ t: number }, { w: number }>({
      t: async (_: unknown, use: (v: number) => Promise<void>) => use(1),
      w: [
        async ({ t }: { t: number }, use: (v: number) => Promise<void>) => use(t),
        { scope: 'worker' },
      ],
    } as never);
    const cyclic = test.extend<{ a: number; b: number }>({
      a: async ({ b }, use) => use(b),
      b: async ({ a }, use) => use(a),
    });
    const { attempts } = await runInline(() => {
      workerUsesTest('w', ({ w }) => void w);
      cyclic('cycle', ({ a }) => void a);
    });
    expect(attempts('w')[0]?.errors[0]?.message).toContain(
      'Fixture "t" is a test fixture, but fixture "w" asks for it',
    );
    expect(attempts('cycle')[0]?.errors[0]?.message).toContain(
      'Fixtures depend on each other in a cycle: a -> b -> a',
    );

    const inBeforeAll = test.extend<{ t: number }>({ t: 1 });
    const { statuses, attempts: att2 } = await runInline(() => {
      inBeforeAll.beforeAll((({ t }: { t: number }) => void t) as never);
      inBeforeAll('x', () => undefined);
    });
    expect(statuses('x')).toEqual(['failed']);
    expect(att2('x')[0]?.errors[0]?.message).toContain('a beforeAll hook of the file asks for it');
  });

  it('fails a test whose fixture forgets use() or throws in teardown', async () => {
    const it2 = test.extend<{ lazy: number; broken: number }>({
      lazy: async () => undefined,
      broken: async (_, use) => {
        await use(1);
        throw new Error('teardown failed');
      },
    });
    const { attempts, statuses } = await runInline(() => {
      it2('lazy', ({ lazy }) => void lazy);
      it2('broken', ({ broken }) => void broken);
    });
    expect(attempts('lazy')[0]?.errors[0]?.message).toContain(
      'Fixture "lazy" returned without calling use()',
    );
    expect(statuses('broken')).toEqual(['failed']);
    expect(attempts('broken')[0]?.errors[0]?.message).toBe('teardown failed');
  });

  it('passes testInfo to test fixtures and the body', async () => {
    let fromFixture: TestInfo | undefined;
    let fromBody: TestInfo | undefined;
    const it2 = test.extend<{ info: string }>({
      info: async (_, use, testInfo) => {
        fromFixture = testInfo;
        await use(testInfo.title);
      },
    });
    await runInline(() => {
      it2.describe('d', () => {
        it2('t', ({ info }, testInfo) => {
          fromBody = testInfo;
          void info;
        });
      });
    });
    expect(fromBody).toBe(fromFixture);
    expect(fromBody).toMatchObject({
      title: 't',
      titlePath: ['d', 't'],
      file: FILE,
      retry: 0,
      retries: 0,
      timeoutMs: 5_000,
      workerIndex: 0,
    });
  });
});
