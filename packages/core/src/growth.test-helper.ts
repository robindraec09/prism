/**
 * Timing checks that do not depend on how fast the machine is (P0-34). A wall-clock bound
 * tight enough to catch a regression also fails when a shared CI runner stalls (GC,
 * descheduling); a growth ratio does not, because both sizes run on the same machine, the
 * runs of the two sizes alternate (a slow spell hits both), and the fastest runs are kept.
 */

/**
 * Time limit for a test that measures growth with {@link doublingRatio}: it times dozens of
 * calls, and CI's coverage run is several times slower than a plain run. It is not the check
 * (the ratio is); it is long enough that slow code fails on the ratio, not on the timeout.
 */
export const GROWTH_TIMEOUT = 30_000;

/**
 * How much slower `work` gets when its size doubles: the fastest timed call at `2 * size`
 * over the fastest at `size`, after one untimed warm-up call of each. The calls come in
 * `attempts` rounds of `runs` calls of each size, the two sizes taking turns. About 2 for
 * linear work and about 4 for quadratic work.
 *
 * A stall only makes a call slower, so the fastest call of each size, over all rounds, is the
 * closest to its real cost (P0-37). Comparing the fastest calls of one round at a time, and
 * keeping the smallest of those ratios, let a round whose small calls were all slowed report
 * a quadratic scan as 3.1.
 *
 * With `below`, it stops at the first round from the third on at which the ratio so far is
 * under `below`, so a busy runner can be given many rounds and an idle one still needs only
 * three: on a loaded runner, work of a few milliseconds per call may need several rounds
 * before both sizes have had a fast call (P0-37). It does not stop sooner because the first
 * round alone can be misleading: its small calls were seen to run as slowly as its large
 * ones (a ratio near 1).
 *
 * @example
 * ```ts
 * const add = (n: number) => { const set = new Set<number>(); for (let i = 0; i < n; i++) set.add(i); };
 * expect(doublingRatio(add, 5_000, { attempts: 10, below: 3 })).toBeLessThan(3);
 * ```
 */
export function doublingRatio(
  work: (size: number) => void,
  size: number,
  { runs = 7, attempts = 3, below = 0 } = {},
): number {
  work(size);
  work(2 * size);
  let small = Number.POSITIVE_INFINITY;
  let large = Number.POSITIVE_INFINITY;
  let ratio = Number.POSITIVE_INFINITY;
  for (let a = 0; a < attempts; a++) {
    for (let r = 0; r < runs; r++) {
      let start = performance.now();
      work(size);
      small = Math.min(small, performance.now() - start);
      start = performance.now();
      work(2 * size);
      large = Math.min(large, performance.now() - start);
    }
    // A timer coarser than the work (a clamped clock) would divide by zero.
    ratio = large / Math.max(small, 0.001);
    if (a >= 2 && ratio < below) break;
  }
  return ratio;
}
