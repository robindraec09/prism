import type { HttpClient } from '@prismtest/api';
import { describe, expect, test } from 'vitest';

import { ArrivalExecutor, arrivalsDue, iterationClient } from './arrival.js';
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
    /** Calls `stop()` once this settles: lets a test stop at a point it controls, not a time. */
    stopWhen?: Promise<unknown>;
    newClient?: () => HttpClient;
    now?: () => number;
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
    now: extra.now,
  });
  if (extra.stopBeforeRun) ex.stop();
  const done = ex.run();
  if (extra.stopAfterStart) ex.stop();
  // Stop on rejection too; `finally` would re-raise it as an unhandled rejection.
  const stop = (): void => ex.stop();
  void extra.stopWhen?.then(stop, stop);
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

/** A fake client whose requests settle only when their signal aborts; records each signal. */
function hangingClient(signals: AbortSignal[]): HttpClient {
  const hang = (_url: unknown, o?: { signal?: AbortSignal }) => {
    const signal = o?.signal;
    if (signal === undefined) throw new Error('request sent without a signal');
    signals.push(signal);
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }),
    );
  };
  return { get: hang, post: hang, extend: () => hangingClient(signals) } as unknown as HttpClient;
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
    // A frozen clock: however slow the machine, no time passes between run() and stop(), so the
    // next arrival (due 100 ms later) is never due.
    const d = await run(share(10, 10_000, 1), 10_000, () => undefined, {
      stopAfterStart: true,
      now: () => 0,
    });
    // run() starts the arrival at offset 0 at once.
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

  test("gives each iteration its own signal and passes it to the user's requests", async () => {
    const scenarioSignals: AbortSignal[] = [];
    const requestSignals: AbortSignal[] = [];
    const own = new AbortController();
    // The run is stopped once the third iteration's requests are in flight, not by the clock.
    // With a duration just long enough for three arrivals, a slow machine (event loop stalled
    // past the window) ends generation while the one user is still busy: the third arrival is
    // queued, then dropped when the end timer fires before the setImmediate drain starts it.
    // The 2 s duration is only a fallback, well under the test timeout: if the third iteration
    // never starts, the run still ends and the assertions below say what went wrong.
    let thirdInFlight!: () => void;
    const stopWhen = new Promise<void>((resolve) => (thirdInFlight = resolve));
    const d = await run(
      share(1000, 2_000, 1), // one user runs every iteration
      2_000,
      async ({ api, signal }) => {
        scenarioSignals.push(signal);
        // Listeners on the iteration's signal must not pile up on the user across iterations.
        signal.addEventListener('abort', () => undefined);
        const first = api.get('/a').catch(() => undefined);
        const second = api
          .extend({})
          .post('/b', { signal: own.signal })
          .catch(() => undefined);
        // The fake requests hang until aborted: end the iteration by aborting this one.
        if (scenarioSignals.length < 3) {
          await Promise.race([first, Promise.resolve()]);
          return;
        }
        thirdInFlight();
        await Promise.all([first, second]);
      },
      { gracefulStopMs: 0, stopWhen, newClient: () => hangingClient(requestSignals) },
    );
    expect(d.completed).toBe(2);
    expect(d.interrupted).toBe(1);
    expect(new Set(scenarioSignals).size).toBe(scenarioSignals.length);
    // Every request carried its iteration's signal (the second combined with the scenario's).
    expect(requestSignals).toHaveLength(6);
    for (const [i, signal] of scenarioSignals.entries()) {
      expect(requestSignals[2 * i]).toBe(signal);
      expect(requestSignals[2 * i + 1]).not.toBe(signal);
    }
    // Interrupting the third iteration aborted its requests in flight, and only its own.
    expect(scenarioSignals.map((s) => s.aborted)).toEqual([false, false, true]);
    expect(requestSignals.map((s) => s.aborted)).toEqual([false, false, false, false, true, true]);
  });

  test('aborts requests of a scenario that never reads its signal, and only on interrupt', async () => {
    // P0-29: without `signal` read, requests carry the user's signal (no controller per
    // iteration). Interrupting must still abort them, and a signal read late is already aborted.
    const requestSignals: AbortSignal[] = [];
    const late: AbortSignal[] = [];
    let iterations = 0;
    let thirdInFlight!: () => void;
    const stopWhen = new Promise<void>((resolve) => (thirdInFlight = resolve));
    const d = await run(
      share(1000, 2_000, 1),
      2_000,
      async (ctx) => {
        iterations++;
        const req = ctx.api.get('/a').catch(() => undefined);
        if (iterations < 3) {
          await Promise.race([req, Promise.resolve()]);
          return;
        }
        thirdInFlight();
        await req;
        late.push(ctx.signal);
      },
      { gracefulStopMs: 0, stopWhen, newClient: () => hangingClient(requestSignals) },
    );
    expect(d.completed).toBe(2);
    expect(d.interrupted).toBe(1);
    expect(requestSignals).toHaveLength(3);
    // One user and its one signal, aborted by the interrupt with the interrupt's reason (the
    // fake requests of the two completed iterations hang until then too).
    expect(new Set(requestSignals).size).toBe(1);
    expect(requestSignals[0]?.aborted).toBe(true);
    expect(String((requestSignals[0]?.reason as Error).message)).toMatch(/interrupted/);
    // The interrupted iteration's own signal, first read after the interrupt, is aborted.
    await new Promise((resolve) => setImmediate(resolve));
    expect(late.every((s) => s.aborted)).toBe(true);
  });
});

test('the scenario context spreads and destructures with every member', async () => {
  const seen: { keys: string[]; signal: AbortSignal; same: boolean }[] = [];
  await run(share(1000, 3, 1), 3, (ctx) => {
    const { signal } = ctx;
    seen.push({ keys: Object.keys({ ...ctx }).sort(), signal, same: ctx.signal === signal });
  });
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) {
    expect(s.keys).toEqual(['api', 'data', 'signal', 'sleep', 'vu']);
    expect(s.signal).toBeInstanceOf(AbortSignal);
    expect(s.same).toBe(true);
  }
  expect(new Set(seen.map((s) => s.signal)).size).toBe(seen.length);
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

describe('iterationClient', () => {
  test('passes through cookies and close, and keeps a signal the request already has', async () => {
    const seen: unknown[] = [];
    let closed = 0;
    const base = {
      request: (_u: unknown, o: unknown) => seen.push(o),
      cookies: 'jar',
      close: () => {
        closed++;
        return Promise.resolve();
      },
    } as unknown as HttpClient;
    const sig = new AbortController().signal;
    const c = iterationClient(base, () => sig);
    void c.request('/x', { method: 'PURGE', signal: sig });
    void c.request('/y');
    expect(seen).toEqual([{ method: 'PURGE', signal: sig }, { signal: sig }]);
    expect(c.cookies).toBe('jar');
    await c.close();
    expect(closed).toBe(1);
  });
});
