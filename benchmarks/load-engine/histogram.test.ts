// Runs with the built-in runner (no dependencies): node --test benchmarks/load-engine/histogram.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COUNTS_LENGTH,
  Histogram,
  highestEquivalent,
  indexOf,
  lowestEquivalent,
} from './histogram.ts';

test('values below 2048 µs are exact', () => {
  for (let v = 0; v < 2048; v++) {
    assert.equal(indexOf(v), v);
    assert.equal(lowestEquivalent(v), v);
    assert.equal(highestEquivalent(v), v);
  }
});

test('buckets are contiguous, monotonic and within 1/1024 relative width', () => {
  let prevHigh = -1;
  for (let i = 0; i < COUNTS_LENGTH; i++) {
    const lo = lowestEquivalent(i);
    const hi = highestEquivalent(i);
    assert.equal(lo, prevHigh + 1, `gap before index ${i}`);
    assert.equal(indexOf(lo), i);
    assert.equal(indexOf(hi), i);
    if (lo >= 2048) assert.ok((hi - lo + 1) / lo <= 1 / 1024 + 1e-12);
    prevHigh = hi;
  }
  assert.equal(prevHigh, 0xffffffff);
});

test('percentiles match an exact sort within one bucket width', () => {
  let seed = 42;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const h = new Histogram();
  const values: number[] = [];
  for (let i = 0; i < 100_000; i++) {
    // log-normal-ish spread from ~50 µs to seconds
    const v = Math.round(Math.exp(4 + rnd() * 10));
    values.push(v);
    h.record(v);
  }
  values.sort((a, b) => a - b);
  for (const p of [50, 90, 95, 99, 99.9]) {
    const exact = values[Math.ceil((p / 100) * values.length) - 1] ?? Number.NaN;
    const got = h.percentile(p);
    assert.ok(got >= exact, `p${p}: ${got} < exact ${exact}`);
    assert.ok(got - exact <= Math.max(1, exact / 1024), `p${p}: ${got} vs ${exact}`);
  }
  assert.equal(h.percentile(100), values[values.length - 1]);
  assert.equal(h.min, values[0]);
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
  assert.deepEqual([...m.counts], [...all.counts]);
  assert.equal(m.total, all.total);
  assert.equal(m.min, all.min);
  assert.equal(m.max, all.max);
  assert.equal(m.percentile(95), all.percentile(95));
});

test('clamps out-of-range and negative values', () => {
  const h = new Histogram();
  h.record(-5);
  h.record(2 ** 40);
  assert.equal(h.min, 0);
  assert.equal(h.max, 0xffffffff);
  assert.equal(h.clamped, 1);
  assert.equal(new Histogram().percentile(99), 0);
});
