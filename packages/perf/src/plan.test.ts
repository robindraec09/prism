import { describe, expect, test } from 'vitest';

import { resolveModel } from './define.js';
import { arrivalCount, arrivalOffset, autoWorkers, splitModel } from './plan.js';

const model = (rate: number, duration: number, vus: number) =>
  resolveModel({ type: 'constant-arrival-rate', rate, duration, vus });

describe('arrivalCount', () => {
  test.each([
    [200, 1000, 200],
    [3, 1000, 3],
    [0.1, 3000, 1],
    [0.5, 2000, 1],
    [0.5, 2001, 2],
    [5000, 10_000, 50_000],
    [7, 1, 1],
  ])('rate %d for %d ms -> %d arrivals', (rate, ms, n) => {
    expect(arrivalCount(rate, ms)).toBe(n);
  });
});

describe('splitModel', () => {
  test('interleaves arrivals so the shares add up exactly and cover each offset once', () => {
    const m = model(1000, 1003, 10);
    const shares = splitModel(m, 3);
    expect(shares.map((s) => s.arrivals).reduce((a, b) => a + b)).toBe(arrivalCount(1000, 1003));
    const offsets = shares.flatMap((s) =>
      Array.from({ length: s.arrivals }, (_, k) => arrivalOffset(s, k)),
    );
    offsets.sort((a, b) => a - b);
    expect(offsets).toEqual(Array.from({ length: 1003 }, (_, j) => j));
  });

  test('splits virtual users evenly with unique id ranges', () => {
    const shares = splitModel(model(100, 1000, 10), 4);
    expect(shares.map((s) => s.vus)).toEqual([3, 3, 2, 2]);
    expect(shares.map((s) => s.vuIdOffset)).toEqual([0, 3, 6, 8]);
  });

  test('never uses more workers than virtual users, and a worker may get no arrivals', () => {
    expect(splitModel(model(100, 1000, 2), 8)).toHaveLength(2);
    const shares = splitModel(model(1, 1000, 4), 4);
    expect(shares.map((s) => s.arrivals)).toEqual([1, 0, 0, 0]);
  });
});

describe('autoWorkers', () => {
  test('the PRD scenario (5,000/s) gets one worker; heavier models get more, capped by cores - 1', () => {
    expect(autoWorkers(model(5000, 1000, 5000), 8)).toBe(1);
    expect(autoWorkers(model(25_000, 1000, 5000), 8)).toBe(3);
    expect(autoWorkers(model(100_000, 1000, 50_000), 8)).toBe(7);
    expect(autoWorkers(model(100_000, 1000, 50_000), 2)).toBe(1);
    expect(autoWorkers(model(100_000, 1000, 2), 16)).toBe(2);
  });
});
