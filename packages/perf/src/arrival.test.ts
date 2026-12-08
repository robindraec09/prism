import type { HttpClient } from '@prismtest/api';
import { describe, expect, test } from 'vitest';

import { ArrivalExecutor, arrivalsDue } from './arrival.js';
import type { Scenario } from './define.js';
import { ThreadMetrics, type IntervalDelta } from './metrics.js';
import { arrivalOffset, splitModel, type WorkerShare } from './plan.js';
import { resolveModel } from './define.js';

const client = {} as HttpClient;

function share(rate: number, durationMs: number, vus: number, workers = 1, index = 0): WorkerShare {
  const shares = splitModel(
    resolveModel({ type: 'constant-arrival-rate', rate, duration: durationMs, vus }),
    workers,
  );
  return shares[index] as WorkerShare;
}

async function run<T>(
  s: WorkerShare,
  durationMs: number,
  scenario: Scenario<T>,
  extra: {
    gracefulStopMs?: number;
    data?: T[];
    stopAfterStart?: boolean;
    stopBeforeRun?: boolean;
    newClient?: () => HttpClient;
    onInterrupt?: () => void;
  } = {},
): Promise<IntervalDelta> {
  const metrics = new ThreadMetrics();
  const ex = new ArrivalExecutor<T>({
    share: s,
    durationMs,
    gracefulStopMs: extra.gracefulStopMs ?? 10_000,
    scenario,
    newClient: extra.newClient ?? (() => client),
    data: extra.data,
    metrics,
    onInterrupt: extra.onInterrupt,
  });
  if (extra.stopBeforeRun) ex.stop();
  const done = ex.run();
  if (extra.stopAfterStart) ex.stop();
  await done;
  expect(ex.active).toBe(0);
  expect(ex.queued).toBe(0);
  const d = metrics.flush();
  // The invariant every run keeps, whatever the timing.
  expect(d.due).toBe(ex.due);
  expect(d.started + d.dropped).toBe(d.due);
  expect(d.completed + d.failed + d.interrupted).toBe(d.started);
  return d;
}

/**
 * A fake client whose requests hang until their own `signal` aborts or `cut()` is called (as the
 * worker closing its pools would); records the options each request got.
 */
function hangingClient(seen: unknown[], cut: { fns: (() => void)[] }): HttpClient {
  const hang = (_url: unknown, o?: { signal?: AbortSignal }) => {
    seen.push(o);
    return new Promise((_, reject) => {
      const fail = () => reject(new Error('socket hang up'));
      o?.signal?.addEventListener('abort', fail, { once: true });
      cut.fns.push(fail);
    });
  };
  return { get: hang } as unknown as HttpClient;
}

describe('ArrivalExecutor', () => {
  test('accounts for every due arrival exactly once', async () => {
    const d = await run(share(1000, 50, 5), 50, () => undefined);
    expect(d.due).toBe(50);
    expect(d.started + d.dropped).toBe(50);
    expect(d.completed).toBe(d.started);
    expect(d.failed + d.interrupted).toBe(0);
    expect(d.iterationDuration.total).toBe(d.started);
    expect(d.iterationCorrected.total).toBe(50);
    // Only arrivals that found a free user carry generator lag; the first always does.
    expect(d.scheduleLag.total).toBeGreaterThanOrEqual(1);
    expect(d.scheduleLag.total).toBeLessThanOrEqual(d.started);
  });

  test('queues arrivals when every user is busy, drops them at the stop and interrupts the rest', async () => {
    const signals: AbortSignal[] = [];
    const d = await run(
      share(1000, 20, 2),
      20,
      async ({ signal }) => {
        signals.push(signal);
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        );
      },
      { gracefulStopMs: 0 },
    );
    expect(d.started).toBe(2);
    expect(d.dropped).toBe(18);
    // Queued, or never generated if the scheduler's timer had not caught up by the stop.
    expect(d.queued).toBeLessThanOrEqual(18);
    expect(d.interrupted).toBe(2);
    expect(d.completed + d.failed).toBe(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
    // Dropped and interrupted iterations are censored into the corrected histogram.
    expect(d.iterationCorrected.total).toBe(20);
    expect(d.iterationDuration.total).toBe(0);
  });

  test('gives users unique ids from their share and the matching data row', async () => {
    const seen = new Map<number, string | undefined>();
    const s = share(1000, 30, 6, 2, 1); // ids 4..6
    await run(
      s,
      30,
      async ({ vu, data }) => {
        seen.set(vu.id, data);
        await Promise.resolve();
      },
      { data: ['a', 'b'] },
    );
    expect(seen.size).toBeGreaterThan(0);
    for (const [id, row] of seen) {
      expect(id).toBeGreaterThanOrEqual(4);
      expect(id).toBeLessThanOrEqual(6);
      expect(row).toBe(['a', 'b'][(id - 1) % 2]);
    }
  });

  test('keeps per-user state and counts the iterations a user ran before', async () => {
    const counts: number[] = [];
    await run(share(1000, 20, 1), 20, ({ vu }) => {
      vu.state['n'] = ((vu.state['n'] as number | undefined) ?? 0) + 1;
      counts.push(vu.iterations);
      if (vu.state['n'] !== vu.iterations + 1) throw new Error('state lost');
    });
    expect(counts).toEqual(counts.map((_, i) => i));
  });

  test('counts sync throws and rejections as failed, with their messages', async () => {
    let n = 0;
    const d = await run(share(1000, 10, 2), 10, async () => {
      n++;
      if (n % 2) throw new TypeError('odd');
      await Promise.reject(new Error('even'));
    });
    expect(d.failed).toBe(d.started);
    expect(d.completed).toBe(0);
    const errors = new Map(d.errors);
    expect((errors.get('TypeError: odd') ?? 0) + (errors.get('Error: even') ?? 0)).toBe(d.failed);
  });

  test('stop() before the second arrival is due ends the run without dropping later arrivals', async () => {
    const d = await run(share(10, 10_000, 1), 10_000, () => undefined, { stopAfterStart: true });
    // run() starts the arrival at offset 0 at once; the next one is due 100 ms later.
    expect(d).toMatchObject({ due: 1, started: 1, completed: 1, dropped: 0 });
  });

  test('stop() before run() makes run() end at once with nothing due', async () => {
    let calls = 0;
    const t = performance.now();
    const d = await run(share(1000, 10_000, 1), 10_000, () => void calls++, {
      stopBeforeRun: true,
    });
    expect(performance.now() - t).toBeLessThan(5_000);
    expect(calls).toBe(0);
    expect(d).toMatchObject({ due: 0, started: 0, dropped: 0 });
  });

  // Above 1,000/s per worker several arrivals share each 1 ms timer tick, and the end timer can
  // fire up to 1 ms before the duration against performance.now(): every planned arrival must
  // still be accounted for, in every run.
  test.each([
    [10_000, 30, 20],
    [2_000, 50, 30],
  ])('accounts for all of %i/s × %i ms in each of %i runs', async (rate, durationMs, runs) => {
    for (let i = 0; i < runs; i++) {
      const s = share(rate, durationMs, 10_000);
      const d = await run(s, durationMs, () => undefined);
      // Synchronous iterations with enough users: nothing waits, nothing is dropped.
      expect(d).toMatchObject({ due: s.arrivals, started: s.arrivals, dropped: 0, queued: 0 });
      expect(d.iterationCorrected.total).toBe(s.arrivals);
    }
  });

  test('gives each iteration its own signal; requests get it only when the scenario passes it', async () => {
    const scenarioSignals: AbortSignal[] = [];
    const seen: unknown[] = [];
    const cut = { fns: [] as (() => void)[] };
    let interrupts = 0;
    let abortedAtInterrupt: boolean[] = [];
    const d = await run(
      share(1000, 20, 1), // one user runs every iteration
      20,
      async ({ api, signal }) => {
        scenarioSignals.push(signal);
        // A listener per iteration: with one signal per user these would pile up.
        signal.addEventListener('abort', () => undefined);
        if (scenarioSignals.length < 3) return;
        // The third iteration hangs until interrupted: one request with its signal, one without.
        await Promise.allSettled([api.get('/a', { signal }), api.get('/b')]);
      },
      {
        gracefulStopMs: 0,
        newClient: () => hangingClient(seen, cut),
        onInterrupt: () => {
          interrupts++;
          abortedAtInterrupt = scenarioSignals.map((s) => s.aborted);
          for (const f of cut.fns) f();
        },
      },
    );
    expect(d.completed).toBe(2);
    expect(d.interrupted).toBe(1);
    expect(new Set(scenarioSignals).size).toBe(3);
    // The engine adds nothing to a request's options.
    expect(seen).toEqual([{ signal: scenarioSignals[2] }, undefined]);
    // onInterrupt runs once, after the interrupted iteration's signal was aborted.
    expect(interrupts).toBe(1);
    expect(abortedAtInterrupt).toEqual([false, false, true]);
  });

  test('a run without interrupts never calls onInterrupt', async () => {
    let interrupts = 0;
    await run(share(1000, 10, 2), 10, () => undefined, { onInterrupt: () => interrupts++ });
    expect(interrupts).toBe(0);
  });
});

describe('arrivalsDue', () => {
  test("matches the scheduler's own comparison for any cutoff", () => {
    for (const [rate, durationMs, workers] of [
      [3, 2_000, 1],
      [1000, 50, 1],
      [7, 1_000, 3],
      [10_000, 30, 4],
      [333.3, 100, 2],
    ] as const) {
      for (let index = 0; index < workers; index++) {
        const s = share(rate, durationMs, 1_000, workers, index);
        const t0 = 1234.5678;
        for (let c = -2; c <= durationMs + 2; c += 0.25) {
          let want = 0;
          while (want < s.arrivals && t0 + arrivalOffset(s, want) <= t0 + c) want++;
          expect(arrivalsDue(s, t0, t0 + c)).toBe(want);
        }
        expect(arrivalsDue(s, t0, t0 + durationMs)).toBe(s.arrivals);
      }
    }
  });
});
