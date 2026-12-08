/**
 * Saturation warnings (`docs/design/load-engine.md`, "Saturation warning"): evaluated per worker
 * every interval; a condition must hold for `consecutive` intervals in a row before it warns.
 */

/** Thresholds; defaults are the design note's initial values (to be re-calibrated on 8 cores). */
export interface SaturationThresholds {
  /** Event-loop utilisation of a worker, 0–1. Default 0.85. */
  readonly elu: number;
  /** Event-loop delay p99 of a worker, minus the monitor's resolution, in ms. Default 20. */
  readonly eventLoopDelayP99Ms: number;
  /** Schedule lag p99 (actual minus intended iteration start) of a worker, in ms. Default 20. */
  readonly scheduleLagP99Ms: number;
  /** Process CPU as a fraction of `workers` cores. Default 0.9. */
  readonly cpu: number;
  /** Intervals in a row a condition must hold. Default 3. */
  readonly consecutive: number;
}

export const DEFAULT_SATURATION: SaturationThresholds = Object.freeze({
  elu: 0.85,
  eventLoopDelayP99Ms: 20,
  scheduleLagP99Ms: 20,
  cpu: 0.9,
  consecutive: 3,
});

/** One worker's health over one interval. */
export interface WorkerSample {
  /** ms since the run started. */
  readonly atMs: number;
  readonly elu: number;
  readonly eventLoopDelayP99Ms: number;
  /** `NaN` when no arrival started on a free virtual user in the interval (queued starts carry no lag). */
  readonly scheduleLagP99Ms: number;
  /** Arrivals in the interval that found every virtual user busy. */
  readonly queued: number;
}

/**
 * - `generator-saturated`: the load generator (a worker, or the process's CPU) is overloaded, so
 *   latencies include generator delay and the requested rate may not be reached; results are not
 *   trustworthy.
 * - `vus-exhausted`: the generator is healthy but arrivals had to wait for a free virtual user:
 *   the system under test is slower than the arrival rate allows. Raise `vus`, or accept that the
 *   target is saturated.
 * - `dropped-iterations`: arrivals that were due never started.
 * - `interrupted-iterations`: iterations were still running when the graceful stop ran out.
 */
export type SaturationKind =
  | 'generator-saturated'
  | 'vus-exhausted'
  | 'dropped-iterations'
  | 'interrupted-iterations';

/** A warning about the run's trustworthiness. */
export interface SaturationWarning {
  readonly kind: SaturationKind;
  /** Worker index, or `undefined` for the whole process or run. */
  readonly worker: number | undefined;
  /** ms since the run started (end of the interval that triggered it, or the run's end). */
  readonly atMs: number;
  readonly message: string;
}

/** Per-worker health over the run (for reports). */
export interface WorkerHealth {
  readonly worker: number;
  readonly maxElu: number;
  readonly maxEventLoopDelayP99Ms: number;
  readonly maxScheduleLagP99Ms: number;
  /** Intervals in which a generator-saturation condition held. */
  readonly saturatedIntervals: number;
  readonly intervals: number;
}

interface WorkerState {
  genStreak: number;
  vuStreak: number;
  warnedGen: boolean;
  warnedVus: boolean;
  maxElu: number;
  maxEld: number;
  maxLag: number;
  saturated: number;
  intervals: number;
}

const round = (n: number, digits = 2): number => Number(n.toFixed(digits));

/**
 * Turns interval samples into warnings. Each kind warns at most once per worker (and once for
 * the process), so a long saturated run produces one warning, not one per second; per-worker
 * totals are in {@link SaturationMonitor.health}.
 *
 * @example
 * ```ts
 * const monitor = new SaturationMonitor(2);
 * monitor.observeWorker(0, { atMs: 1000, elu: 0.97, eventLoopDelayP99Ms: 3, scheduleLagP99Ms: 1, queued: 0 });
 * monitor.warnings; // a 'generator-saturated' warning after 3 such intervals in a row
 * ```
 */
export class SaturationMonitor {
  readonly warnings: SaturationWarning[] = [];
  private readonly t: SaturationThresholds;
  private readonly workers: WorkerState[];
  private readonly onWarning: ((w: SaturationWarning) => void) | undefined;
  private cpuStreak = 0;
  private warnedCpu = false;

  constructor(
    workers: number,
    thresholds: Partial<SaturationThresholds> = {},
    onWarning?: (w: SaturationWarning) => void,
  ) {
    this.onWarning = onWarning;
    this.t = { ...DEFAULT_SATURATION, ...thresholds };
    this.workers = Array.from({ length: workers }, () => ({
      genStreak: 0,
      vuStreak: 0,
      warnedGen: false,
      warnedVus: false,
      maxElu: 0,
      maxEld: 0,
      maxLag: 0,
      saturated: 0,
      intervals: 0,
    }));
  }

  private emit(w: SaturationWarning): void {
    this.warnings.push(w);
    this.onWarning?.(w);
  }

  /** Feeds one worker's interval sample. */
  observeWorker(index: number, s: WorkerSample): void {
    const st = this.workers[index];
    if (st === undefined) return;
    const t = this.t;
    st.intervals++;
    st.maxElu = Math.max(st.maxElu, s.elu);
    st.maxEld = Math.max(st.maxEld, s.eventLoopDelayP99Ms);
    if (!Number.isNaN(s.scheduleLagP99Ms)) st.maxLag = Math.max(st.maxLag, s.scheduleLagP99Ms);
    const reasons: string[] = [];
    if (s.elu > t.elu) reasons.push(`event-loop utilisation ${round(s.elu)} > ${t.elu}`);
    if (s.eventLoopDelayP99Ms > t.eventLoopDelayP99Ms) {
      reasons.push(
        `event-loop delay p99 ${round(s.eventLoopDelayP99Ms, 1)} ms > ${t.eventLoopDelayP99Ms} ms`,
      );
    }
    if (s.scheduleLagP99Ms > t.scheduleLagP99Ms) {
      reasons.push(
        `schedule lag p99 ${round(s.scheduleLagP99Ms, 1)} ms > ${t.scheduleLagP99Ms} ms`,
      );
    }
    if (reasons.length > 0) {
      st.saturated++;
      st.genStreak++;
      st.vuStreak = 0;
      if (st.genStreak >= t.consecutive && !st.warnedGen) {
        st.warnedGen = true;
        this.emit({
          kind: 'generator-saturated',
          worker: index,
          atMs: s.atMs,
          message:
            `Load generator worker ${index} is saturated (${reasons.join(', ')}) for ${t.consecutive} intervals in a row. ` +
            'Latencies include generator delay and the requested rate may not be reached: use more workers, a bigger machine, or less load per machine.',
        });
      }
      return;
    }
    st.genStreak = 0;
    st.vuStreak = s.queued > 0 ? st.vuStreak + 1 : 0;
    if (st.vuStreak >= t.consecutive && !st.warnedVus) {
      st.warnedVus = true;
      this.emit({
        kind: 'vus-exhausted',
        worker: index,
        atMs: s.atMs,
        message:
          `Worker ${index}: arrivals waited for a free virtual user for ${t.consecutive} intervals in a row while the generator was healthy. ` +
          'The system under test is slower than the arrival rate allows: raise `vus`, or treat the target as saturated.',
      });
    }
  }

  /** Feeds the process's CPU use over an interval, as a fraction of `cores` (0–1+). */
  observeProcess(atMs: number, cpuFraction: number, cores: number): void {
    if (cpuFraction > this.t.cpu) {
      this.cpuStreak++;
      if (this.cpuStreak >= this.t.consecutive && !this.warnedCpu) {
        this.warnedCpu = true;
        this.emit({
          kind: 'generator-saturated',
          worker: undefined,
          atMs,
          message:
            `The load generator process used ${Math.round(cpuFraction * 100)} % of ${cores} core(s) for ${this.t.consecutive} intervals in a row (threshold ${Math.round(this.t.cpu * 100)} %). ` +
            'Latencies include generator delay: use more workers, a bigger machine, or less load per machine.',
        });
      }
    } else {
      this.cpuStreak = 0;
    }
  }

  /**
   * End-of-run checks on the totals. `scheduleLagP99Ms` is the run-wide generator lag: a run
   * whose saturation came in bursts too short for the per-interval rule still warns once here.
   */
  finish(
    atMs: number,
    totals: { scheduled: number; dropped: number; interrupted: number; missed?: number },
    scheduleLagP99Ms = 0,
  ): void {
    const t = this.t;
    if (
      scheduleLagP99Ms > t.scheduleLagP99Ms &&
      !this.warnings.some((w) => w.kind === 'generator-saturated')
    ) {
      this.emit({
        kind: 'generator-saturated',
        worker: undefined,
        atMs,
        message:
          `Iterations started late: schedule lag p99 over the run was ${round(scheduleLagP99Ms, 1)} ms (> ${t.scheduleLagP99Ms} ms), so the load generator was saturated at times. ` +
          'Latencies include generator delay: use more workers, a bigger machine, or less load per machine.',
      });
    }
    if (totals.dropped > 0) {
      const missed = totals.missed ?? 0;
      this.emit({
        kind: 'dropped-iterations',
        worker: undefined,
        atMs,
        message:
          `${totals.dropped} of ${totals.scheduled} scheduled iterations never started (every virtual user busy, or the generator fell behind), so the requested rate was not reached. ` +
          (missed > 0
            ? `${missed} of them were never generated at all, which is a load-engine fault: please report it. `
            : '') +
          'Corrected latency percentiles are lower bounds.',
      });
    }
    if (totals.interrupted > 0) {
      this.emit({
        kind: 'interrupted-iterations',
        worker: undefined,
        atMs,
        message: `${totals.interrupted} iterations were still running when the run stopped and were interrupted. Corrected latency percentiles are lower bounds.`,
      });
    }
  }

  /** Per-worker health totals. */
  health(): WorkerHealth[] {
    return this.workers.map((st, worker) => ({
      worker,
      maxElu: round(st.maxElu, 3),
      maxEventLoopDelayP99Ms: round(st.maxEld, 3),
      maxScheduleLagP99Ms: round(st.maxLag, 3),
      saturatedIntervals: st.saturated,
      intervals: st.intervals,
    }));
  }
}
