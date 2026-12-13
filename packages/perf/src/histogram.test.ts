import { describe, expect, test } from 'vitest';
import {
  COUNTS_LENGTH,
  Histogram,
  highestEquivalent,
  indexOf,
  lowestEquivalent,
} from './histogram.js';

describe('bucket layout', () => {
  test('values below 2048 µs are exact', () => {
    for (let v = 0; v < 2048; v++) {
      expect(indexOf(v)).toBe(v);
      expect(lowestEquivalent(v)).toBe(v);
      expect(highestEquivalent(v)).toBe(v);
    }
  });

  test('buckets are contiguous, monotonic and within 1/1024 relative width', () => {
    let prevHigh = -1;
    for (let i = 0; i < COUNTS_LENGTH; i++) {
      const lo = lowestEquivalent(i);
      const hi = highestEquivalent(i);
      expect(lo).toBe(prevHigh + 1);
      expect(indexOf(lo)).toBe(i);
      expect(indexOf(hi)).toBe(i);
      if (lo >= 2048) expect((hi - lo + 1) / lo).toBeLessThanOrEqual(1 / 1024 + 1e-12);
      prevHigh = hi;
    }
    expect(prevHigh).toBe(0xffffffff);
  });
});

describe('Histogram', () => {
  test('percentiles match an exact sort within one bucket width, never below', () => {
    let seed = 42;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const h = new Histogram();
    const values: number[] = [];
    for (let i = 0; i < 100_000; i++) {
      // log-spread from ~50 µs to seconds
      const v = Math.round(Math.exp(4 + rnd() * 10));
      values.push(v);
      h.record(v);
    }
    values.sort((a, b) => a - b);
    for (const p of [50, 90, 95, 99, 99.9]) {
      const exact = values[Math.ceil((p / 100) * values.length) - 1] ?? Number.NaN;
      const got = h.percentile(p);
      expect(got).toBeGreaterThanOrEqual(exact);
      expect(got - exact).toBeLessThanOrEqual(Math.max(1, exact / 1024));
    }
    expect(h.percentile(100)).toBe(values[values.length - 1]);
    expect(h.min).toBe(values[0]);
  });

  test('p <= 0 returns the minimum, p >= 100 the maximum, NaN throws', () => {
    const h = new Histogram();
    for (const v of [300, 5, 70_000]) h.record(v);
    expect(h.percentile(0)).toBe(5);
    expect(h.percentile(-10)).toBe(5);
    expect(h.percentile(100)).toBe(70_000);
    expect(h.percentile(150)).toBe(70_000);
    expect(() => h.percentile(Number.NaN)).toThrow(RangeError);
  });

  test('merge equals recording into one histogram', () => {
    const a = new Histogram();
    const b = new Histogram();
    const all = new Histogram();
    for (let i = 1; i <= 5000; i++) {
      (i % 2 ? a : b).record(i * 7);
      all.record(i * 7);
    }
    const m = Histogram.from(a.snapshot());
    m.merge(b.snapshot());
    expect([...m.counts]).toEqual([...all.counts]);
    expect(m.total).toBe(all.total);
    expect(m.min).toBe(all.min);
    expect(m.max).toBe(all.max);
    expect(m.percentile(95)).toBe(all.percentile(95));
  });

  test('clamps out-of-range and negative values', () => {
    const h = new Histogram();
    h.record(-5);
    h.record(2 ** 40);
    expect(h.min).toBe(0);
    expect(h.max).toBe(0xffffffff);
    expect(h.clamped).toBe(1);
    expect(new Histogram().percentile(99)).toBe(0);
  });

  test('rejects NaN and Infinity without corrupting the counters', () => {
    const h = new Histogram();
    h.record(Number.NaN);
    h.record(Number.POSITIVE_INFINITY);
    h.record(Number.NEGATIVE_INFINITY);
    h.record(10);
    expect(h.invalid).toBe(3);
    expect(h.total).toBe(1);
    expect(h.sum).toBe(10);
    expect(h.percentile(50)).toBe(10);
    const m = new Histogram();
    m.merge(h.snapshot());
    expect(m.invalid).toBe(3);
  });
});

describe('encode / mergeEncoded', () => {
  test('round-trips the counters and totals', () => {
    const h = new Histogram();
    for (const v of [0, 5, 5, 2047, 2048, 1_000_000, 2 ** 40]) h.record(v);
    h.record(Number.NaN);
    const e = h.encode();
    expect(e.index.length).toBe(6);
    const m = new Histogram();
    m.mergeEncoded(e);
    expect([...m.counts]).toEqual([...h.counts]);
    expect([m.total, m.min, m.max, m.sum, m.clamped, m.invalid]).toEqual([
      h.total,
      h.min,
      h.max,
      h.sum,
      h.clamped,
      h.invalid,
    ]);
  });

  test('an empty encoding leaves the target unchanged', () => {
    const m = new Histogram();
    m.record(10);
    m.mergeEncoded(new Histogram().encode());
    expect([m.total, m.min, m.max]).toEqual([1, 10, 10]);
  });

  test('encode and reset visit only touched counters, with the same result as a full scan', () => {
    let seed = 7;
    const rnd = (): number => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const sparse = new Histogram();
    const merged = new Histogram();
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 2000; i++) sparse.record(Math.exp(rnd() * 16));
      const dense = Histogram.from(sparse.snapshot()); // counters given: always scans
      const e = sparse.encode();
      expect([...e.index]).toEqual([...dense.encode().index]);
      expect([...e.count]).toEqual([...dense.encode().count]);
      expect([...e.index]).toEqual([...e.index].sort((a, b) => a - b));
      merged.mergeEncoded(e);
      merged.merge(dense.snapshot());
      sparse.reset();
      expect(sparse.counts.every((c) => c === 0)).toBe(true);
      expect(sparse.encode().index.length).toBe(0);
    }
    // Counters touched through merge/mergeEncoded are tracked too.
    const fromMerged = Histogram.from(merged.snapshot()).encode();
    expect([...merged.encode().index]).toEqual([...fromMerged.index]);
    merged.reset();
    expect(merged.counts.every((c) => c === 0)).toBe(true);
  });

  test('falls back to a full scan after direct writes marked with markDense()', () => {
    const h = new Histogram();
    h.record(10);
    h.counts[5000] = 3;
    h.markDense();
    expect([...h.encode().index]).toEqual([10, 5000]);
    h.reset();
    expect(h.counts.every((c) => c === 0)).toBe(true);
    // Back to tracking after the reset.
    h.record(20);
    expect([...h.encode().index]).toEqual([20]);
  });

  test('is a copy: resetting the source does not change it', () => {
    const h = new Histogram();
    h.record(42);
    const e = h.encode();
    h.reset();
    expect([...e.count]).toEqual([1]);
    expect(e.total).toBe(1);
  });
});
