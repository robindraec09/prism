import type { IncomingMessage, ServerResponse } from 'node:http';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { COOKIE_PAIR_CAP_WARNING_CODE } from '@prismtest/core';

import {
  cookiePairCapWarning,
  rejectedFlags,
  runLoadTest,
  withoutFlags,
  workerExecArgv,
} from './run.js';
import type { SaturationWarning } from './saturation.js';
import { fixture, sourceExecArgv, startServer, TARGET_ENV } from './test-fixtures/hooks.js';

// Each run starts worker threads that load TypeScript sources: allow for slow CI machines.
const RUN_TIMEOUT = 60_000;

let server: Awaited<ReturnType<typeof startServer>>;
const hits = { hello: 0, fail: 0, login: 0, me: 0 };
let sessions = 0;
let cookies = 0;
let onHang: (() => void) | undefined;

function handler(req: IncomingMessage, res: ServerResponse): void {
  const path = (req.url ?? '').split('?')[0];
  if (path === '/hello') {
    hits.hello++;
    res.end('hello');
  } else if (path === '/fail') {
    hits.fail++;
    res.statusCode = 500;
    res.end('nope');
  } else if (path === '/login') {
    hits.login++;
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const user = new URLSearchParams(body).get('user') ?? '';
      const sid = `${user}-${++sessions}`;
      res.setHeader('set-cookie', `sid=${sid}; Path=/; HttpOnly`);
      res.setHeader('x-sid', sid);
      res.end();
    });
  } else if (path === '/hang') {
    // Never answered; the client must abort it.
    const cb = onHang;
    onHang = undefined;
    cb?.();
  } else if (path === '/cookie') {
    // A new pair every time: the jar replaces `sid`, but registers each value it stores.
    res.setHeader('set-cookie', `sid=c${++cookies}; Path=/`);
    res.end();
  } else if (path === '/me') {
    hits.me++;
    const sid = /(?:^|;\s*)sid=([^;]*)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
    res.end(sid);
  } else {
    res.statusCode = 404;
    res.end();
  }
}

beforeAll(async () => {
  server = await startServer(handler);
});
afterAll(() => server.close());

const reset = (): void => {
  hits.hello = hits.fail = hits.login = hits.me = 0;
  vi.stubEnv(TARGET_ENV, server.url);
};

describe('runLoadTest', () => {
  test(
    'runs a constant arrival rate on 2 workers and merges their metrics',
    async () => {
      reset();
      const result = await runLoadTest(fixture('basic.load.ts'), {
        workers: 2,
        execArgv: sourceExecArgv,
      });
      const it = result.iterations;
      expect(result.name).toBe('basic.load');
      expect(result.workers).toBe(2);
      expect(result.stopped).toBe(false);
      // Every due arrival is accounted for exactly once, however fast the machine is.
      expect(result.planned).toBe(200);
      expect(it.scheduled).toBe(200);
      expect(it.started + it.dropped).toBe(200);
      expect(it.missed).toBe(0);
      expect(it.completed + it.failed + it.interrupted).toBe(it.started);
      expect(it.failed).toBe(0);
      expect(it.completed).toBeGreaterThan(0);
      // One request per completed iteration, all seen by the server and by the metrics.
      expect(hits.hello).toBe(it.completed);
      expect(result.http.count).toBe(it.completed);
      expect(result.requests['hello']?.count).toBe(it.completed);
      expect(result.requests['hello']?.statuses).toEqual({ '200': it.completed });
      expect(result.http.failed).toBe(0);
      expect(result.http.errorRate).toBe(0);
      // Merged percentiles are ordered and positive.
      const l = result.http.latency;
      expect(l.count).toBe(it.completed);
      expect(l.minMs).toBeGreaterThan(0);
      expect(l.p50Ms).toBeLessThanOrEqual(l.p95Ms);
      expect(l.p95Ms).toBeLessThanOrEqual(l.p99Ms);
      expect(l.p99Ms).toBeLessThanOrEqual(l.maxMs);
      expect(it.corrected.count).toBe(it.completed + it.dropped);
      expect(it.duration.count).toBe(it.completed);
      expect(it.scheduleLag.count).toBeGreaterThan(0);
      expect(it.scheduleLag.count).toBeLessThanOrEqual(it.started);
      expect(result.health.map((h) => h.worker)).toEqual([0, 1]);
      expect(result.health.every((h) => h.intervals >= 1)).toBe(true);
      expect(result.http.throughput).toBeGreaterThan(0);
    },
    RUN_TIMEOUT,
  );

  test(
    'runs a named export; a request can still buffer its body',
    async () => {
      reset();
      const result = await runLoadTest(fixture('basic.load.ts'), {
        exportName: 'buffered',
        workers: 1,
        execArgv: sourceExecArgv,
      });
      expect(result.iterations.scheduled).toBe(10);
      expect(result.iterations.failed).toBe(0);
      expect(result.errors).toEqual([]);
    },
    RUN_TIMEOUT,
  );

  test(
    'gives every virtual user its own cookie session and data row',
    async () => {
      reset();
      const result = await runLoadTest(fixture('session.load.ts'), {
        workers: 2,
        execArgv: sourceExecArgv,
      });
      expect(result.errors).toEqual([]);
      expect(result.iterations.failed).toBe(0);
      expect(result.iterations.completed).toBeGreaterThan(0);
      // At most one login per virtual user (6), and every /me request was answered.
      expect(hits.login).toBeGreaterThan(0);
      expect(hits.login).toBeLessThanOrEqual(6);
      expect(result.requests['me']?.count).toBe(hits.me);
    },
    RUN_TIMEOUT,
  );

  test(
    'counts failed requests per key and iteration errors by message',
    async () => {
      reset();
      const result = await runLoadTest(fixture('errors.load.ts'), {
        workers: 2,
        execArgv: sourceExecArgv,
      });
      const it = result.iterations;
      expect(it.completed).toBe(0);
      expect(it.failed).toBe(it.started - it.interrupted);
      expect(result.errors).toEqual([{ message: 'Error: boom 500', count: it.failed }]);
      const fail = result.requests[`GET ${server.url}/fail`];
      expect(fail?.count).toBe(hits.fail);
      expect(fail?.failed).toBe(hits.fail);
      expect(fail?.errorRate).toBe(1);
      expect(fail?.statuses).toEqual({ '500': hits.fail });
      expect(result.requests['ok']?.failed).toBe(0);
      expect(result.http.count).toBe(hits.fail + hits.hello);
      expect(result.http.failed).toBe(hits.fail);
    },
    RUN_TIMEOUT,
  );

  test(
    'warns when a worker saturates and reports the dropped arrivals',
    async () => {
      const live: SaturationWarning[] = [];
      const result = await runLoadTest(fixture('saturate.load.ts'), {
        workers: 1,
        intervalMs: 100,
        execArgv: sourceExecArgv,
        onWarning: (w) => live.push(w),
      });
      const kinds = result.warnings.map((w) => `${w.kind}:${String(w.worker)}`);
      expect(kinds).toContain('generator-saturated:0');
      expect(kinds).toContain('dropped-iterations:undefined');
      expect(kinds).not.toContain('vus-exhausted:0');
      expect(live).toEqual(result.warnings);
      const it = result.iterations;
      expect(it.started + it.dropped).toBe(100);
      expect(it.dropped).toBeGreaterThan(0);
      expect(it.queued).toBeGreaterThan(0);
      expect(it.correctedIsLowerBound).toBe(true);
      expect(result.health[0]?.saturatedIntervals).toBeGreaterThanOrEqual(3);
      expect(result.health[0]?.maxElu).toBeGreaterThan(0.85);
    },
    RUN_TIMEOUT,
  );

  test(
    'interrupts iterations that outlive the graceful stop, aborting their signal',
    async () => {
      const result = await runLoadTest(fixture('interrupt.load.ts'), {
        workers: 2,
        execArgv: sourceExecArgv,
      });
      const it = result.iterations;
      expect(it.scheduled).toBe(2);
      expect(it.started).toBe(2);
      expect(it.interrupted).toBe(2);
      expect(it.completed + it.failed).toBe(0);
      expect(it.corrected.count).toBe(2);
      expect(result.warnings.map((w) => w.kind)).toContain('interrupted-iterations');
    },
    RUN_TIMEOUT,
  );

  test(
    'an already aborted signal resolves as stopped without running anything',
    async () => {
      const ac = new AbortController();
      ac.abort();
      const result = await runLoadTest(fixture('interrupt.load.ts'), {
        workers: 1,
        execArgv: sourceExecArgv,
        signal: ac.signal,
      });
      expect(result.stopped).toBe(true);
      expect(result.elapsedMs).toBe(0);
      expect(result.planned).toBe(2);
      expect(result.iterations).toMatchObject({ scheduled: 0, started: 0, dropped: 0, missed: 0 });
      expect(result.health.every((h) => h.intervals === 0)).toBe(true);
      expect(result.warnings).toEqual([]);
    },
    RUN_TIMEOUT,
  );

  test(
    'an abort before the workers are ready terminates them and resolves at once',
    async () => {
      const ac = new AbortController();
      // The workers never finish importing the module, so without the abort this never settles.
      const timer = setTimeout(() => ac.abort(), 300);
      const result = await runLoadTest(fixture('hang.load.ts'), {
        workers: 2,
        execArgv: sourceExecArgv,
        signal: ac.signal,
      });
      clearTimeout(timer);
      expect(result.stopped).toBe(true);
      expect(result.elapsedMs).toBe(0);
      expect(result.iterations).toMatchObject({ scheduled: 0, started: 0, dropped: 0 });
      expect(result.health.every((h) => h.intervals === 0)).toBe(true);
    },
    RUN_TIMEOUT,
  );

  test(
    'stops early through an AbortSignal once running, aborting requests in flight',
    async () => {
      reset();
      const ac = new AbortController();
      onHang = () => ac.abort(); // the first iteration's request reached the server
      const result = await runLoadTest(fixture('abort.load.ts'), {
        workers: 1,
        execArgv: sourceExecArgv,
        signal: ac.signal,
      });
      const it = result.iterations;
      expect(result.stopped).toBe(true);
      expect(result.planned).toBe(100);
      expect(result.elapsedMs).toBeLessThan(10_000);
      // Only what was due by the stop is scheduled, and all of it is accounted for.
      expect(it.scheduled).toBeGreaterThanOrEqual(1);
      expect(it.scheduled).toBeLessThan(100);
      expect(it.started + it.dropped).toBe(it.scheduled);
      expect(it.missed).toBe(0);
      // Every started iteration was waiting on /hang: interrupted, never completed.
      expect(it.started).toBeGreaterThanOrEqual(1);
      expect(it.interrupted).toBe(it.started);
      expect(it.completed + it.failed).toBe(0);
      // The interrupted iterations' requests were aborted (no response: status 0).
      expect(result.requests['hang']?.count).toBe(it.started);
      expect(result.requests['hang']?.statuses).toEqual({ '0': it.started });
    },
    RUN_TIMEOUT,
  );

  test(
    'runs when the host process has flags Node.js rejects in workers',
    async () => {
      reset();
      const saved = process.execArgv;
      // V8 and per-process flags: passing them to `new Worker` throws ERR_WORKER_INVALID_EXEC_ARGV.
      process.execArgv = [...saved, '--max-old-space-size=2048', '--title', 'prism-perf-test'];
      let result;
      try {
        result = await runLoadTest(fixture('basic.load.ts'), {
          exportName: 'buffered',
          workers: 1,
          execArgv: sourceExecArgv,
        });
      } finally {
        process.execArgv = saved;
      }
      expect(result.iterations.scheduled).toBe(10);
      expect(result.iterations.failed).toBe(0);
    },
    RUN_TIMEOUT,
  );

  test(
    'rejects when the caller passes a flag Node.js rejects in workers',
    async () => {
      await expect(
        runLoadTest(fixture('basic.load.ts'), {
          workers: 1,
          execArgv: [...sourceExecArgv, '--max-old-space-size=2048'],
        }),
      ).rejects.toThrow(/Load worker 0 could not start: .*--max-old-space-size=2048/);
    },
    RUN_TIMEOUT,
  );

  describe('maxCookiePairs (P0-35)', () => {
    /**
     * Runs `fn` and returns the warnings with core's `COOKIE_PAIR_CAP_WARNING_CODE` the process
     * emitted meanwhile (so the tests below also check that run.ts's copy of the code matches).
     */
    async function capWarnings(fn: () => Promise<unknown>): Promise<Error[]> {
      const seen: Error[] = [];
      const listener = (w: Error): void => {
        if ((w as NodeJS.ErrnoException).code === COOKIE_PAIR_CAP_WARNING_CODE) seen.push(w);
      };
      process.on('warning', listener);
      try {
        await fn();
        // emitWarning delivers on the next tick.
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off('warning', listener);
      }
      return seen;
    }

    test(
      "applies the load test's cap in every worker thread and warns once per run",
      async () => {
        reset();
        cookies = 0;
        let result: Awaited<ReturnType<typeof runLoadTest>> | undefined;
        const warnings = await capWarnings(async () => {
          result = await runLoadTest(fixture('cookies.load.ts'), {
            workers: 2,
            intervalMs: 50,
            execArgv: sourceExecArgv,
          });
        });
        expect(result?.iterations.failed).toBe(0);
        // Both threads store far more than 3 distinct pairs (each response sets a new one), so
        // both reach the cap; the run still warns once.
        expect(cookies).toBeGreaterThan(2 * 3 + 2);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.message).toBe(cookiePairCapWarning(3, 2));
        expect(warnings[0]?.message).toMatch(/reached maxCookiePairs \(3\)/);
      },
      RUN_TIMEOUT,
    );

    test(
      "takes runLoadTest's maxCookiePairs over the load test's, and is silent under the cap",
      async () => {
        reset();
        cookies = 0;
        const warnings = await capWarnings(() =>
          runLoadTest(fixture('cookies.load.ts'), {
            workers: 2,
            maxCookiePairs: 10_000,
            execArgv: sourceExecArgv,
          }),
        );
        expect(cookies).toBeGreaterThan(2 * 3 + 2);
        expect(warnings).toEqual([]);
      },
      RUN_TIMEOUT,
    );

    test('rejects a maxCookiePairs that is not a whole number >= 1', async () => {
      await expect(
        runLoadTest(fixture('basic.load.ts'), { maxCookiePairs: 0, execArgv: sourceExecArgv }),
      ).rejects.toThrow(/maxCookiePairs must be a whole number >= 1, but got 0/);
    });

    test('words the warning with the setting, both places to set it and what stays masked', () => {
      const text = cookiePairCapWarning(10_000, 4);
      expect(text).toContain('reached maxCookiePairs (10,000)');
      expect(text).toContain('each of its 4 worker thread(s) keeps at most 10,000');
      expect(text).toContain('Cookie and Set-Cookie headers');
      expect(text).toContain('maxCookiePairs in loadTest() (or the runLoadTest option)');
    });
  });

  test('rejects an export that is not a load test', async () => {
    await expect(
      runLoadTest(fixture('interrupt.load.ts'), { exportName: 'notALoadTest' }),
    ).rejects.toThrow(/Export "notALoadTest" of .*interrupt\.load\.ts is not a load test/);
  });

  test(
    'rejects with the error when a worker cannot load the module',
    async () => {
      await expect(
        runLoadTest(fixture('worker-throws.load.ts'), { workers: 2, execArgv: sourceExecArgv }),
      ).rejects.toThrow(/Load worker \d failed: Error: database seed missing in this worker/);
    },
    RUN_TIMEOUT,
  );
});

describe('workerExecArgv', () => {
  test('inherits the host flags unless something must be added', () => {
    expect(workerExecArgv(true, [], ['--x'], true)).toBeUndefined();
    expect(workerExecArgv(false, [], ['--x'], false)).toBeUndefined();
    expect(workerExecArgv(false, ['--y'], ['--x'], true)).toEqual(['--x', '--y']);
  });

  test('adds --experimental-strip-types when TypeScript must load and Node does not strip', () => {
    expect(workerExecArgv(true, [], ['--x'], false)).toEqual(['--x', '--experimental-strip-types']);
    expect(workerExecArgv(true, [], ['--no-experimental-strip-types'], false)).toBeUndefined();
  });

  test("leaves out rejected host flags and their separate values, never the caller's", () => {
    const host = ['--max-old-space-size=2048', '--title', 'x', '--import', 'y', '--expose-gc'];
    const rejected = new Set(['--max-old-space-size=2048', '--title', '--expose-gc']);
    expect(workerExecArgv(false, ['--z'], host, true, rejected)).toEqual(['--import', 'y', '--z']);
    expect(withoutFlags(['--title', '--x'], new Set(['--title']))).toEqual(['--x']);
  });
});

describe('rejectedFlags', () => {
  test('reads the flags from ERR_WORKER_INVALID_EXEC_ARGV and ignores other errors', async () => {
    const { Worker } = await import('node:worker_threads');
    let error: unknown;
    try {
      // Throws synchronously, before a thread starts.
      new Worker('', { eval: true, execArgv: ['--max-old-space-size=2048', '--title', 'x'] });
    } catch (err) {
      error = err;
    }
    expect(rejectedFlags(error)).toEqual(['--max-old-space-size=2048', '--title']);
    expect(rejectedFlags(new Error('x: --y'))).toBeUndefined();
    expect(rejectedFlags(undefined)).toBeUndefined();
  });
});
