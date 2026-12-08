import type { HttpClient } from '@prismtest/api';
import { describe, expect, test } from 'vitest';

import { ArrivalExecutor } from './arrival.js';
import type { Scenario } from './define.js';
import { ThreadMetrics, type IntervalDelta } from './metrics.js';
import { splitModel, type WorkerShare } from './plan.js';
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
  extra: { gracefulStopMs?: number; data?: T[]; stopAfterStart?: boolean } = {},
): Promise<IntervalDelta> {
  const metrics = new ThreadMetrics();
  const ex = new ArrivalExecutor<T>({
    share: s,
    durationMs,
    gracefulStopMs: extra.gracefulStopMs ?? 10_000,
    scenario,
    newClient: () => client,
    data: extra.data,
    metrics,
  });
  const done = ex.run();
  if (extra.stopAfterStart) ex.stop();
  await done;
  expect(ex.active).toBe(0);
  expect(ex.queued).toBe(0);
  return metrics.flush();
}

describe('ArrivalExecutor', () => {
  test('accounts for every due arrival exactly once', async () => {
    const d = await run(share(1000, 50, 5), 50, () => undefined);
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

  test('stop() before the first arrival is due ends the run without dropping later arrivals', async () => {
    const d = await run(share(10, 10_000, 1), 10_000, () => undefined, { stopAfterStart: true });
    // Only the arrival at offset 0 can have been due.
    expect(d.started + d.dropped).toBeLessThanOrEqual(1);
  });
});
