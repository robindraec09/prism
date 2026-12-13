import { describe, expect, test } from 'vitest';

import { SaturationMonitor, type SaturationWarning, type WorkerSample } from './saturation.js';

const healthy: Omit<WorkerSample, 'atMs'> = {
  elu: 0.2,
  eventLoopDelayP99Ms: 2,
  scheduleLagP99Ms: 1,
  queued: 0,
};

function feed(m: SaturationMonitor, worker: number, samples: Partial<WorkerSample>[]): void {
  samples.forEach((s, i) => m.observeWorker(worker, { ...healthy, atMs: (i + 1) * 1000, ...s }));
}

describe('SaturationMonitor', () => {
  test.each([
    ['ELU', { elu: 0.9 }, /event-loop utilisation 0\.9 > 0\.85/],
    ['event-loop delay', { eventLoopDelayP99Ms: 25 }, /event-loop delay p99 25 ms > 20 ms/],
    ['schedule lag', { scheduleLagP99Ms: 40 }, /schedule lag p99 40 ms > 20 ms/],
  ])('warns once when %s stays over its threshold for 3 intervals', (_, bad, text) => {
    const live: SaturationWarning[] = [];
    const m = new SaturationMonitor(2, {}, (w) => live.push(w));
    feed(m, 1, [bad, bad]);
    expect(m.warnings).toEqual([]);
    feed(m, 1, [bad, bad, bad, bad]);
    expect(m.warnings).toHaveLength(1);
    expect(m.warnings[0]).toMatchObject({ kind: 'generator-saturated', worker: 1, atMs: 1000 });
    expect(m.warnings[0]?.message).toMatch(text);
    expect(live).toEqual(m.warnings);
    expect(m.health()[1]).toMatchObject({ saturatedIntervals: 6, intervals: 6 });
    expect(m.health()[0]).toMatchObject({ saturatedIntervals: 0, intervals: 0 });
  });

  test('a healthy interval resets the streak', () => {
    const m = new SaturationMonitor(1);
    feed(m, 0, [{ elu: 1 }, { elu: 1 }, {}, { elu: 1 }, { elu: 1 }]);
    expect(m.warnings).toEqual([]);
  });

  test('NaN schedule lag (nothing started) is healthy', () => {
    const m = new SaturationMonitor(1, { consecutive: 1 });
    feed(m, 0, [{ scheduleLagP99Ms: Number.NaN }]);
    expect(m.warnings).toEqual([]);
    expect(m.health()[0]?.maxScheduleLagP99Ms).toBe(0);
  });

  test('queued arrivals on a healthy generator mean the target is too slow, not the generator', () => {
    const m = new SaturationMonitor(1);
    feed(m, 0, [{ queued: 3 }, { queued: 1 }, { queued: 9 }]);
    expect(m.warnings.map((w) => w.kind)).toEqual(['vus-exhausted']);
    const n = new SaturationMonitor(1);
    feed(n, 0, [
      { queued: 3, elu: 0.99 },
      { queued: 3, elu: 0.99 },
      { queued: 3, elu: 0.99 },
    ]);
    expect(n.warnings.map((w) => w.kind)).toEqual(['generator-saturated']);
  });

  test('process CPU over the threshold for 3 intervals warns for the process', () => {
    const m = new SaturationMonitor(2, { consecutive: 2, cpu: 0.5 });
    m.observeProcess(1000, 0.6, 2);
    m.observeProcess(2000, 0.4, 2);
    m.observeProcess(3000, 0.6, 2);
    m.observeProcess(4000, 0.7, 2);
    m.observeProcess(5000, 0.7, 2);
    expect(m.warnings).toHaveLength(1);
    expect(m.warnings[0]).toMatchObject({
      kind: 'generator-saturated',
      worker: undefined,
      atMs: 4000,
    });
    expect(m.warnings[0]?.message).toMatch(/used 70 % of 2 core\(s\)/);
  });

  test('finish() reports dropped and interrupted iterations', () => {
    const m = new SaturationMonitor(1);
    m.finish(5000, { scheduled: 100, dropped: 0, interrupted: 0 });
    expect(m.warnings).toEqual([]);
    m.finish(5000, { scheduled: 100, dropped: 7, interrupted: 2 });
    expect(m.warnings.map((w) => w.kind)).toEqual(['dropped-iterations', 'interrupted-iterations']);
    expect(m.warnings[0]?.message).toMatch(/^7 of 100 scheduled iterations never started/);
    expect(m.warnings[0]?.message).not.toMatch(/never generated/);
  });

  test('finish() says when due arrivals were never generated', () => {
    const m = new SaturationMonitor(1);
    m.finish(5000, { scheduled: 100, dropped: 3, interrupted: 0, missed: 2 });
    expect(m.warnings.map((w) => w.kind)).toEqual(['dropped-iterations']);
    expect(m.warnings[0]?.message).toMatch(/2 of them were never generated at all/);
  });

  test('finish() warns once on run-wide generator lag unless saturation was already reported', () => {
    const m = new SaturationMonitor(1);
    m.finish(5000, { scheduled: 10, dropped: 0, interrupted: 0 }, 19);
    expect(m.warnings).toEqual([]);
    m.finish(5000, { scheduled: 10, dropped: 0, interrupted: 0 }, 181.6);
    expect(m.warnings).toHaveLength(1);
    expect(m.warnings[0]).toMatchObject({ kind: 'generator-saturated', worker: undefined });
    expect(m.warnings[0]?.message).toMatch(/schedule lag p99 over the run was 181\.6 ms/);
    m.finish(6000, { scheduled: 10, dropped: 0, interrupted: 0 }, 181.6);
    expect(m.warnings).toHaveLength(1);
  });
});
