import type { HttpClient } from '@prismtest/api';
import { describe, expect, test, vi } from 'vitest';

import { ArrivalExecutor, arrivalsDue, iterationClient, type RequestSignals } from './arrival.js';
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
    /** Metrics to record into (a subclass lets a test act at a point inside the executor). */
    metrics?: ThreadMetrics;
    /** Gets the executor before `run()` starts it. */
    onExecutor?: (ex: ArrivalExecutor<T>) => void;
  } = {},
): Promise<IntervalDelta> {
  const metrics = extra.metrics ?? new ThreadMetrics();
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
  extra.onExecutor?.(ex);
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

  test('starts due arrivals on a user that went idle in the turn generation ends, after a stall', async () => {
    // One user, 10/s, frozen clock. The first iteration stalls the clock to 250 ms, so the next
    // scheduler tick finds arrivals 1 and 2 (due at 100 and 200 ms) and queues them behind the
    // busy user. The iteration ends once both are queued; generation ends right after, in a
    // microtask of the same turn: the user is idle, but the drain it scheduled has not run yet.
    // Hooks on the metrics place every step, so nothing depends on how long anything takes.
    let clock = 0;
    let ex: ArrivalExecutor<unknown> | undefined;
    let ended = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    class Hooked extends ThreadMetrics {
      override arrivalQueued(): void {
        super.arrivalQueued();
        if (ex?.queued === 2) release();
      }
      override iterationEnded(...args: Parameters<ThreadMetrics['iterationEnded']>): void {
        super.iterationEnded(...args);
        if (++ended === 1) queueMicrotask(() => ex?.stop());
      }
    }
    const startedAt: number[] = [];
    const d = await run(
      share(10, 10_000, 1),
      10_000,
      async () => {
        startedAt.push(clock);
        if (startedAt.length > 1) return;
        clock = 250; // the stall
        await gate;
      },
      {
        now: () => clock,
        metrics: new Hooked(),
        onExecutor: (e) => (ex = e),
      },
    );
    // Arrivals 0..2 are due by the stop at 250 ms: 0 ran, 1 starts on the idle user, 2 finds it
    // busy and is dropped. Before P0-26b both 1 and 2 were dropped with the user idle.
    expect(d).toMatchObject({ due: 3, started: 2, completed: 2, dropped: 1, queued: 2 });
    expect(startedAt).toEqual([0, 250]);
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
    // Requests without a signal carry the user's (the same for every iteration); the second is
    // the scenario's own signal combined with the iteration's.
    expect(requestSignals).toHaveLength(6);
    const userSignal = requestSignals[0];
    for (const [i, signal] of scenarioSignals.entries()) {
      expect(requestSignals[2 * i]).toBe(userSignal);
      expect(requestSignals[2 * i + 1]).not.toBe(signal);
      expect(requestSignals[2 * i + 1]).not.toBe(userSignal);
    }
    // Retiring the interrupted user aborted every request it had in flight, also those the two
    // finished iterations left hanging, and with them the scopes those iterations' own-signal
    // requests held.
    expect(scenarioSignals.map((s) => s.aborted)).toEqual([true, true, true]);
    expect(requestSignals.every((s) => s.aborted)).toBe(true);
    expect(own.signal.aborted).toBe(false);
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

  test("combines a request's own signal with its iteration's signal, never the user's", async () => {
    // B1 (P0-29 review): AbortSignal.any() keeps every combined signal as a dependant of each
    // source until the source dies. Combined with the user's long-lived signal, a scenario that
    // passes its own signal per request (an expect() poll) would pile one dependant per request
    // on the user for the whole run. The iteration's signal dies with the iteration.
    const requestSignals: AbortSignal[] = [];
    const ownSignals: AbortSignal[] = [];
    const anySources: AbortSignal[][] = [];
    const realAny = AbortSignal.any.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'any').mockImplementation((sources) => {
      anySources.push([...sources]);
      return realAny(sources);
    });
    const ATTEMPTS = 50;
    let iterations = 0;
    let thirdInFlight!: () => void;
    const stopWhen = new Promise<void>((resolve) => (thirdInFlight = resolve));
    try {
      const d = await run(
        share(1000, 2_000, 1), // one user runs every iteration
        2_000,
        async (ctx) => {
          iterations++;
          // Never reads ctx.signal. First a request without a signal (the user's), then a poll
          // with a fresh signal per attempt; the last attempt of each iteration stays in flight.
          const plain = ctx.api.get('/plain').catch(() => undefined);
          let last: Promise<unknown> = Promise.resolve();
          for (let a = 0; a < ATTEMPTS; a++) {
            const own = new AbortController();
            ownSignals.push(own.signal);
            last = ctx.api.get('/poll', { signal: own.signal }).catch(() => undefined);
            if (a < ATTEMPTS - 1) own.abort(new Error('attempt timed out'));
          }
          if (iterations < 3) {
            await Promise.race([plain, last, Promise.resolve()]);
            return;
          }
          thirdInFlight();
          await Promise.all([plain, last]);
        },
        { gracefulStopMs: 0, stopWhen, newClient: () => hangingClient(requestSignals) },
      );
      expect(d.completed).toBe(2);
      expect(d.interrupted).toBe(1);
    } finally {
      spy.mockRestore();
    }
    const perIteration = ATTEMPTS + 1;
    expect(requestSignals).toHaveLength(3 * perIteration);
    // The plain requests carry the user's signal, the same for every iteration.
    const userSignal = requestSignals[0];
    expect(requestSignals[perIteration]).toBe(userSignal);
    expect(requestSignals[2 * perIteration]).toBe(userSignal);
    // Every own-signal request was combined, and never with the user's signal: one iteration
    // signal per iteration, each the second source.
    expect(anySources).toHaveLength(3 * ATTEMPTS);
    expect(
      anySources.every((src) => src.length === 2 && !src.includes(userSignal as AbortSignal)),
    ).toBe(true);
    expect(anySources.map((src) => src[0])).toEqual(ownSignals);
    const iterationSignals = [...new Set(anySources.map((src) => src[1]))];
    expect(iterationSignals).toHaveLength(3);
    // The interrupt aborted the user's signal and every scope an own-signal request still in
    // flight holds: the last attempts of the two finished iterations too, not only the third's.
    expect(iterationSignals.map((s) => s?.aborted)).toEqual([true, true, true]);
    expect(userSignal?.aborted).toBe(true);
    const lastAttempts = [1, 2, 3].map((k) => requestSignals[k * perIteration - 1]);
    expect(lastAttempts.map((s) => s?.aborted)).toEqual([true, true, true]);
    for (const s of lastAttempts)
      expect(String((s?.reason as Error).message)).toMatch(/interrupted/);
  });

  test('scopes fire-and-forget own-signal requests to the gap, never the user, and aborts them on interrupt', async () => {
    // Round 2 (P0-29 review): a request with its own signal sent while no iteration of the user
    // runs (work an iteration started with setImmediate and left behind) must not be combined with
    // the user's long-lived signal either, and must still be aborted when the user is retired.
    const requestSignals: AbortSignal[] = [];
    const ownSignals: AbortSignal[] = [];
    const anySources: AbortSignal[][] = [];
    const sentBetween: boolean[] = [];
    const realAny = AbortSignal.any.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, 'any').mockImplementation((sources) => {
      anySources.push([...sources]);
      return realAny(sources);
    });
    const PER_GAP = 5;
    let iterations = 0;
    let running = false;
    let thirdInFlight!: () => void;
    const stopWhen = new Promise<void>((resolve) => (thirdInFlight = resolve));
    try {
      const d = await run(
        share(20, 2_000, 1), // one user, 50 ms between arrivals: the setImmediate runs in the gap
        2_000,
        async (ctx) => {
          running = true;
          iterations++;
          if (iterations < 3) {
            setImmediate(() => {
              for (let i = 0; i < PER_GAP; i++) {
                const own = new AbortController();
                ownSignals.push(own.signal);
                sentBetween.push(!running);
                void ctx.api.get('/ff', { signal: own.signal }).catch(() => undefined);
              }
            });
            running = false;
            return;
          }
          const plain = ctx.api.get('/plain').catch(() => undefined);
          thirdInFlight();
          await plain;
        },
        { gracefulStopMs: 0, stopWhen, newClient: () => hangingClient(requestSignals) },
      );
      expect(d.completed).toBe(2);
      expect(d.interrupted).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(sentBetween).toEqual(new Array(2 * PER_GAP).fill(true));
    expect(requestSignals).toHaveLength(2 * PER_GAP + 1);
    const userSignal = requestSignals[2 * PER_GAP] as AbortSignal;
    // Combined with one scope per gap, never with the user's signal.
    expect(anySources).toHaveLength(2 * PER_GAP);
    expect(anySources.map((src) => src[0])).toEqual(ownSignals);
    expect(anySources.every((src) => src.length === 2 && src[1] !== userSignal)).toBe(true);
    expect(new Set(anySources.map((src) => src[1])).size).toBe(2);
    // Retiring the user (third iteration interrupted) aborted all of them, the first gap's too.
    expect(requestSignals.every((s) => s.aborted)).toBe(true);
    for (const s of requestSignals)
      expect(String((s.reason as Error).message)).toMatch(/interrupted/);
    expect(ownSignals.some((s) => s.aborted)).toBe(false);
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
  /** Signals that count calls: `plain` for requests without a signal, `scope` held by the rest. */
  function counting(plain: AbortSignal, scope: AbortController) {
    const calls = { plain: 0, hold: 0, release: 0 };
    const signals: RequestSignals = {
      plain: () => (calls.plain++, plain),
      hold: () => (calls.hold++, scope),
      release: (s) => {
        expect(s).toBe(scope);
        calls.release++;
      },
    };
    return { calls, signals };
  }

  test('passes through cookies and close, and keeps a signal the request already has', async () => {
    const seen: unknown[] = [];
    let closed = 0;
    const base = {
      request: (_u: unknown, o: unknown) => (seen.push(o), Promise.resolve({})),
      cookies: 'jar',
      close: () => {
        closed++;
        return Promise.resolve();
      },
    } as unknown as HttpClient;
    const scope = new AbortController();
    const sig = new AbortController().signal;
    const { calls, signals } = counting(sig, scope);
    const c = iterationClient(base, signals);
    await c.request('/x', { method: 'PURGE', signal: scope.signal });
    await c.request('/y');
    expect(seen).toEqual([{ method: 'PURGE', signal: scope.signal }, { signal: sig }]);
    expect(calls).toEqual({ plain: 1, hold: 1, release: 1 });
    expect(c.cookies).toBe('jar');
    await c.close();
    expect(closed).toBe(1);
  });

  test('uses `plain` for requests without a signal and combines own signals with a held scope', async () => {
    const seen: { signal: AbortSignal }[] = [];
    const pending: (() => void)[] = [];
    const base = {
      get: (_u: unknown, o: { signal: AbortSignal }) => {
        seen.push(o);
        const res = { json: () => Promise.resolve({ ok: 1 }), text: () => Promise.resolve('t') };
        return new Promise((resolve) => pending.push(() => resolve(res)));
      },
      extend: () => base,
    } as unknown as HttpClient;
    const fast = new AbortController();
    const scope = new AbortController();
    const { calls, signals } = counting(fast.signal, scope);
    const c = iterationClient(base, signals).extend({});
    const own = new AbortController();
    const a = c.get('/a');
    const b = c.get('/b', { signal: own.signal });
    const d = c.get('/c', { signal: scope.signal });
    expect(seen[0]?.signal).toBe(fast.signal);
    expect(seen[2]?.signal).toBe(scope.signal);
    // Each request asks for exactly the signal it needs, and holds its scope until it settles.
    expect(calls).toEqual({ plain: 1, hold: 2, release: 0 });
    // The combined signal follows the own signal and the scope, not `plain`.
    fast.abort();
    expect(seen[1]?.signal.aborted).toBe(false);
    scope.abort(new Error('scoped'));
    expect(seen[1]?.signal.aborted).toBe(true);
    expect((seen[1]?.signal.reason as Error).message).toBe('scoped');
    for (const settle of pending) settle();
    await Promise.all([a, b, d]);
    expect(calls).toEqual({ plain: 1, hold: 2, release: 2 });
    // The held request's promise keeps json() and text().
    pending.length = 0;
    const e = c.get('/e', { signal: own.signal });
    pending[0]?.();
    await expect(e.json()).resolves.toEqual({ ok: 1 });
    await expect(e.text()).resolves.toBe('t');
  });

  test('graphql() gets the same signals and keeps data() and result()', async () => {
    const seen: { signal: AbortSignal }[] = [];
    const reply = { data: { health: 'ok' } };
    const base = {
      graphql: (o: { signal: AbortSignal }) => {
        seen.push(o);
        const p = Promise.resolve({});
        return Object.assign(p, {
          data: () => Promise.resolve(reply.data),
          result: () => Promise.resolve(reply),
        });
      },
    } as unknown as HttpClient;
    const fast = new AbortController();
    const scope = new AbortController();
    const { calls, signals } = counting(fast.signal, scope);
    const c = iterationClient(base, signals);
    await expect(c.graphql({ query: '{ health }' }).data()).resolves.toEqual({ health: 'ok' });
    expect(seen[0]?.signal).toBe(fast.signal);
    const own = new AbortController();
    const held = c.graphql({ query: '{ health }', signal: own.signal });
    expect(calls).toEqual({ plain: 1, hold: 1, release: 0 });
    scope.abort(new Error('scoped'));
    expect(seen[1]?.signal.aborted).toBe(true);
    await expect(held.result()).resolves.toEqual(reply);
    await expect(held.data()).resolves.toEqual({ health: 'ok' });
    expect(calls).toEqual({ plain: 1, hold: 1, release: 1 });
  });

  test('releases the scope when a held request rejects, and still rejects', async () => {
    const base = {
      get: () => Promise.reject(new Error('refused')),
      post: () => {
        throw new Error('bad options');
      },
    } as unknown as HttpClient;
    const scope = new AbortController();
    const { calls, signals } = counting(new AbortController().signal, scope);
    const c = iterationClient(base, signals);
    const own = new AbortController().signal;
    await expect(c.get('/a', { signal: own })).rejects.toThrow('refused');
    expect(() => c.post('/b', { signal: own })).toThrow('bad options');
    expect(calls).toEqual({ plain: 0, hold: 2, release: 2 });
  });
});
