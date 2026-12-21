/**
 * Timing checks that do not depend on how fast the machine is (P0-34). A wall-clock bound
 * tight enough to catch a regression also fails when a shared CI runner stalls (GC,
 * descheduling); a growth ratio does not, because both sizes run on the same machine, the
 * runs of the two sizes alternate (a slow spell hits both), and the fastest runs are kept.
 */

/**
 * How much slower `work` gets when its size doubles: the fastest of `runs` timed calls at
 * `2 * size` over the fastest at `size`, the two sizes taking turns, after one untimed warm-up
 * call of each. The smallest ratio of `attempts` such measurements is returned, so a stall
 * that survives one does not decide. About 2 for linear work and about 4 for quadratic work
 * (every attempt sees the quadratic growth, so taking the smallest does not hide it).
 */
export function doublingRatio(
  work: (size: number) => void,
  size: number,
  { runs = 7, attempts = 3 } = {},
): number {
  work(size);
  work(2 * size);
  let ratio = Number.POSITIVE_INFINITY;
  for (let a = 0; a < attempts; a++) {
    let small = Number.POSITIVE_INFINITY;
    let large = Number.POSITIVE_INFINITY;
    for (let r = 0; r < runs; r++) {
      let start = performance.now();
      work(size);
      small = Math.min(small, performance.now() - start);
      start = performance.now();
      work(2 * size);
      large = Math.min(large, performance.now() - start);
    }
    // A timer coarser than the work (a clamped clock) would divide by zero.
    ratio = Math.min(ratio, large / Math.max(small, 0.001));
  }
  return ratio;
}
