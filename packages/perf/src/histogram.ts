/**
 * Log-linear ("HDR-style") latency histogram in integer microseconds.
 *
 * Layout (same idea as HdrHistogram with 3 significant digits):
 * - values 0..2047 µs get one bucket each (exact to 1 µs);
 * - above that, every power-of-two range [2^k, 2^(k+1)) is split into 1024 equal sub-buckets,
 *   so the bucket width is at most 1/1024 of the value (relative error <= 0.098 %).
 * - range: 0 µs .. 2^32-1 µs (about 71 minutes); larger values are clamped and counted in
 *   `clamped`.
 *
 * Memory: 23,552 float64 counters (184 KiB), fixed, independent of sample count. Recording is
 * O(1) with no allocation (amortised: the list of touched counters grows by doubling). Histograms
 * merge by adding counters, so worker threads can ship their counters (dense, or only the
 * non-zero ones with {@link Histogram.encode}) to the main thread.
 *
 * Each histogram remembers which counters went from zero to non-zero since the last
 * {@link Histogram.reset}, so {@link Histogram.encode} and `reset()` cost O(touched counters)
 * instead of O(23,552): a worker flushes up to 100 request keys every interval (P0-26 review).
 *
 * Percentiles return the highest value equivalent to the bucket that holds the requested rank
 * (HdrHistogram convention), so a percentile is never under-reported, and over-reported by at most
 * one bucket width.
 *
 * Moved here from the P0-12 benchmark (`benchmarks/load-engine` now imports this file); method
 * and precision: `docs/design/load-engine.md`.
 *
 * @example
 * ```ts
 * const h = new Histogram();
 * h.record(1234); // µs
 * h.percentile(95); // -> 1234
 * ```
 *
 * @module
 */
export const SUB_BUCKET_BITS = 11;
const SUB_BUCKET_COUNT = 1 << SUB_BUCKET_BITS; // 2048
const SUB_BUCKET_HALF = SUB_BUCKET_COUNT >> 1; // 1024
const MAX_VALUE = 0xffffffff;
/** Number of counters: bucket 0 (2048) + 21 half-buckets of 1024 for msb 11..31. */
export const COUNTS_LENGTH = (31 - (SUB_BUCKET_BITS - 1) + 2) * SUB_BUCKET_HALF; // 23552

/** Counter index for a value in µs (an integer in 0 .. 2^32-1). */
export function indexOf(valueUs: number): number {
  const v = valueUs >>> 0;
  if (v < SUB_BUCKET_COUNT) return v;
  const msb = 31 - Math.clz32(v);
  const bucket = msb - (SUB_BUCKET_BITS - 1);
  const sub = Math.floor(v / 2 ** bucket);
  return bucket * SUB_BUCKET_HALF + sub;
}

/** Lowest value that maps to counter `index`. */
export function lowestEquivalent(index: number): number {
  if (index < SUB_BUCKET_COUNT) return index;
  const bucket = Math.floor(index / SUB_BUCKET_HALF) - 1;
  const sub = index - bucket * SUB_BUCKET_HALF;
  return sub * 2 ** bucket;
}

/** Highest value that maps to counter `index`. */
export function highestEquivalent(index: number): number {
  if (index < SUB_BUCKET_COUNT) return index;
  const bucket = Math.floor(index / SUB_BUCKET_HALF) - 1;
  return lowestEquivalent(index) + 2 ** bucket - 1;
}

/** The counters and totals of a {@link Histogram} in dense form. */
export interface HistogramSnapshot {
  counts: Float64Array;
  total: number;
  min: number;
  max: number;
  sum: number;
  clamped: number;
  invalid: number;
}

/**
 * A histogram's non-zero counters only, for shipping interval deltas between threads: a
 * one-second delta usually touches a few hundred of the 23,552 counters.
 */
export interface EncodedHistogram {
  /** Counter indexes, ascending. */
  index: Uint32Array;
  /** Count for each entry of `index`. */
  count: Float64Array;
  total: number;
  min: number;
  max: number;
  sum: number;
  clamped: number;
  invalid: number;
}

/**
 * Log-linear latency histogram in integer microseconds (see the module comment).
 *
 * @example
 * ```ts
 * const h = new Histogram();
 * for (const us of [120, 340, 95_000]) h.record(us);
 * h.percentile(50); // 340
 * ```
 */
export class Histogram {
  /**
   * The counters. Change them only through this class's methods: `encode()` and `reset()` visit
   * only the counters these methods saw become non-zero (call {@link Histogram.markDense} after
   * writing to the array directly).
   */
  counts: Float64Array;
  total = 0;
  min = Number.POSITIVE_INFINITY;
  max = 0;
  sum = 0;
  clamped = 0;
  invalid = 0;
  /** Indexes of counters that became non-zero since the last reset, in first-touch order. */
  private touched = new Uint32Array(16);
  private nTouched = 0;
  /** `true` when `touched` is not known to cover every non-zero counter: scan them all. */
  private dense: boolean;

  constructor(counts?: Float64Array) {
    this.counts = counts ?? new Float64Array(COUNTS_LENGTH);
    this.dense = counts !== undefined;
  }

  /**
   * Declares that `counts` may have been written directly, so the next `encode()` and `reset()`
   * scan every counter.
   */
  markDense(): void {
    this.dense = true;
  }

  private touch(i: number): void {
    if (this.dense) return;
    if (this.nTouched === this.touched.length) {
      if (this.nTouched * 2 > COUNTS_LENGTH) {
        // Tracking would cost more than a scan.
        this.dense = true;
        return;
      }
      const grown = new Uint32Array(this.touched.length * 2);
      grown.set(this.touched);
      this.touched = grown;
    }
    this.touched[this.nTouched++] = i;
  }

  /**
   * Record one value in microseconds. Fractions are rounded, negatives become 0, values above the
   * range are clamped (counted in `clamped`), and NaN/Infinity are rejected (counted in `invalid`).
   */
  record(valueUs: number): void {
    if (!Number.isFinite(valueUs)) {
      this.invalid++;
      return;
    }
    let v = Math.round(valueUs);
    if (v < 0) v = 0;
    if (v > MAX_VALUE) {
      v = MAX_VALUE;
      this.clamped++;
    }
    const i = indexOf(v);
    const c = this.counts[i] ?? 0;
    if (c === 0) this.touch(i);
    this.counts[i] = c + 1;
    this.total++;
    this.sum += v;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
  }

  /** Clears every counter and total. */
  reset(): void {
    if (this.dense) {
      this.counts.fill(0);
      this.dense = false;
    } else {
      const c = this.counts;
      const t = this.touched;
      for (let j = 0; j < this.nTouched; j++) c[t[j] ?? 0] = 0;
    }
    this.nTouched = 0;
    this.total = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.max = 0;
    this.sum = 0;
    this.clamped = 0;
    this.invalid = 0;
  }

  /** Add another histogram's counters into this one. */
  merge(other: HistogramSnapshot): void {
    const c = this.counts;
    const o = other.counts;
    for (let i = 0; i < c.length; i++) {
      const add = o[i] ?? 0;
      if (add === 0) continue;
      const v = c[i] ?? 0;
      if (v === 0) this.touch(i);
      c[i] = v + add;
    }
    this.total += other.total;
    this.sum += other.sum;
    this.clamped += other.clamped;
    this.invalid += other.invalid;
    if (other.min < this.min) this.min = other.min;
    if (other.max > this.max) this.max = other.max;
  }

  /**
   * Value (µs) at percentile `p` in [0, 100]. Returns 0 for an empty histogram; p <= 0 returns the
   * minimum, p >= 100 the maximum, and a NaN percentile throws.
   */
  percentile(p: number): number {
    if (Number.isNaN(p)) throw new RangeError('percentile must be a number');
    if (this.total === 0) return 0;
    if (p >= 100) return this.max;
    if (p <= 0) return this.min;
    const rank = Math.max(1, Math.ceil((p / 100) * this.total));
    let seen = 0;
    const c = this.counts;
    for (let i = 0; i < c.length; i++) {
      seen += c[i] ?? 0;
      if (seen >= rank) return Math.min(highestEquivalent(i), this.max);
    }
    return this.max;
  }

  /** Mean of the recorded values in µs (exact, from the sum); 0 when empty. */
  mean(): number {
    return this.total === 0 ? 0 : this.sum / this.total;
  }

  /** The live counters and totals (not a copy: `counts` is this histogram's own array). */
  snapshot(): HistogramSnapshot {
    return {
      counts: this.counts,
      total: this.total,
      min: this.min,
      max: this.max,
      sum: this.sum,
      clamped: this.clamped,
      invalid: this.invalid,
    };
  }

  /**
   * The non-zero counters and the totals, as a copy. Merge it elsewhere with
   * {@link Histogram.mergeEncoded}.
   */
  encode(): EncodedHistogram {
    const c = this.counts;
    let index: Uint32Array;
    let count: Float64Array;
    if (this.dense) {
      let n = 0;
      for (const v of c) if (v !== 0) n++;
      index = new Uint32Array(n);
      count = new Float64Array(n);
      let j = 0;
      for (let i = 0; i < c.length; i++) {
        const v = c[i] ?? 0;
        if (v !== 0) {
          index[j] = i;
          count[j] = v;
          j++;
        }
      }
    } else {
      // Touched counters only ever grow until reset, so every one of them is non-zero.
      index = this.touched.slice(0, this.nTouched).sort();
      count = new Float64Array(index.length);
      for (let j = 0; j < index.length; j++) count[j] = c[index[j] ?? 0] ?? 0;
    }
    return {
      index,
      count,
      total: this.total,
      min: this.min,
      max: this.max,
      sum: this.sum,
      clamped: this.clamped,
      invalid: this.invalid,
    };
  }

  /** Adds an {@link EncodedHistogram} into this one (same result as {@link Histogram.merge}). */
  mergeEncoded(e: EncodedHistogram): void {
    const c = this.counts;
    for (let j = 0; j < e.index.length; j++) {
      const i = e.index[j] ?? 0;
      const add = e.count[j] ?? 0;
      if (add === 0) continue;
      const v = c[i] ?? 0;
      if (v === 0) this.touch(i);
      c[i] = v + add;
    }
    this.total += e.total;
    this.sum += e.sum;
    this.clamped += e.clamped;
    this.invalid += e.invalid;
    if (e.min < this.min) this.min = e.min;
    if (e.max > this.max) this.max = e.max;
  }

  /** A new histogram with a copy of a snapshot's counters. */
  static from(s: HistogramSnapshot): Histogram {
    const h = new Histogram(new Float64Array(s.counts));
    h.total = s.total;
    h.min = s.min;
    h.max = s.max;
    h.sum = s.sum;
    h.clamped = s.clamped;
    h.invalid = s.invalid;
    return h;
  }
}

/** Percentiles of a latency histogram in milliseconds, rounded to 1 µs. */
export interface LatencySummary {
  count: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p90Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

/**
 * Summarises a µs histogram in milliseconds.
 *
 * @example
 * ```ts
 * summarize(h).p95Ms; // e.g. 1.234
 * ```
 */
export function summarize(h: Histogram): LatencySummary {
  const ms = (us: number): number => Math.round(us) / 1000;
  return {
    count: h.total,
    minMs: h.total === 0 ? 0 : ms(h.min),
    meanMs: ms(h.mean()),
    p50Ms: ms(h.percentile(50)),
    p90Ms: ms(h.percentile(90)),
    p95Ms: ms(h.percentile(95)),
    p99Ms: ms(h.percentile(99)),
    maxMs: ms(h.max),
  };
}
