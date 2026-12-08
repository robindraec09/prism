/**
 * Metrics collection (PERF-3). Each worker records into a {@link ThreadMetrics} and ships an
 * {@link IntervalDelta} every interval; the coordinator adds the deltas into {@link RunMetrics}.
 * Nothing on the request path allocates beyond the request key string.
 */
import type { RequestMetrics } from '@prismtest/api';

import { Histogram, summarize, type EncodedHistogram, type LatencySummary } from './histogram.js';

/** Distinct request keys per worker and per run; later keys are counted under {@link OTHER_KEY}. */
export const MAX_REQUEST_KEYS = 100;
export const OTHER_KEY = '(other)';
/** Distinct error messages kept; later ones are counted under {@link OTHER_ERRORS}. */
export const MAX_ERROR_MESSAGES = 50;
export const OTHER_ERRORS = '(other errors)';
const MAX_MESSAGE_LENGTH = 200;

/** One request key's share of an interval. */
export interface RequestDelta {
  key: string;
  latency: EncodedHistogram;
  count: number;
  failed: number;
  /** Requests cut off by the engine at an interrupt; not in `count`, `latency` or `statuses`. */
  interrupted: number;
  /** `[status, count]`; status 0 means no response. */
  statuses: [number, number][];
}

/** Everything one worker recorded in one interval. Structured-cloneable. */
export interface IntervalDelta {
  requests: RequestDelta[];
  iterationDuration: EncodedHistogram;
  iterationCorrected: EncodedHistogram;
  scheduleLag: EncodedHistogram;
  started: number;
  completed: number;
  failed: number;
  dropped: number;
  interrupted: number;
  /** Arrivals that found every virtual user busy and had to wait. */
  queued: number;
  /** Arrivals due in the run; reported once, when generation ends (0 in earlier intervals). */
  due: number;
  errors: [string, number][];
}

interface RequestAcc {
  latency: Histogram;
  count: number;
  failed: number;
  interrupted: number;
  statuses: Map<number, number>;
}

function newAcc(): RequestAcc {
  return { latency: new Histogram(), count: 0, failed: 0, interrupted: 0, statuses: new Map() };
}

/** Request key: the `name` option, else method and URL without its query. */
export function requestKey(m: Pick<RequestMetrics, 'name' | 'method' | 'url'>): string {
  if (m.name !== undefined) return m.name;
  const q = m.url.indexOf('?');
  return `${m.method} ${q === -1 ? m.url : m.url.slice(0, q)}`;
}

/** `true` when a request counts as failed: no response, or status >= 400. */
export function requestFailed(m: Pick<RequestMetrics, 'error' | 'status'>): boolean {
  return m.error !== undefined || m.status === undefined || m.status >= 400;
}

/** A short, single-line description of a thrown value. */
export function errorMessage(err: unknown): string {
  let text: string;
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    text = `${err.name}${typeof code === 'string' ? ` [${code}]` : ''}: ${err.message}`;
  } else {
    text = `Thrown value: ${String(err)}`;
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : text;
}

function countError(errors: Map<string, number>, message: string, by = 1): void {
  const key = errors.has(message) || errors.size < MAX_ERROR_MESSAGES ? message : OTHER_ERRORS;
  errors.set(key, (errors.get(key) ?? 0) + by);
}

/**
 * Per-worker recorder. Times are µs. {@link ThreadMetrics.flush} returns the interval's delta and
 * starts a new interval.
 */
export class ThreadMetrics {
  private requests = new Map<string, RequestAcc>();
  readonly iterationDuration = new Histogram();
  readonly iterationCorrected = new Histogram();
  readonly scheduleLag = new Histogram();
  private started = 0;
  private completed = 0;
  private failed = 0;
  private dropped = 0;
  private interrupted = 0;
  private queued = 0;
  private due = 0;
  private cutOff = false;
  private errors = new Map<string, number>();

  /**
   * `@prismtest/api` metrics hook. Counts one request per logical request: followed redirect hops
   * (`redirect: true`) are left out, the final hop carries the outcome. After
   * {@link ThreadMetrics.interrupting}, a request that ends with an error was cut off by the engine
   * and counts as interrupted, not as failed.
   */
  readonly onRequest = (m: RequestMetrics): void => {
    if (m.redirect) return;
    let key = requestKey(m);
    let acc = this.requests.get(key);
    if (acc === undefined) {
      if (this.requests.size >= MAX_REQUEST_KEYS) key = OTHER_KEY;
      acc = this.requests.get(key);
      if (acc === undefined) {
        acc = newAcc();
        this.requests.set(key, acc);
      }
    }
    if (this.cutOff && m.error !== undefined) {
      acc.interrupted++;
      return;
    }
    acc.latency.record(m.timings.total * 1000);
    acc.count++;
    if (requestFailed(m)) acc.failed++;
    const status = m.status ?? 0;
    acc.statuses.set(status, (acc.statuses.get(status) ?? 0) + 1);
  };

  /**
   * An iteration started `lagUs` after its intended time. Only arrivals that found a free
   * virtual user go into the schedule lag (pure generator lag); a queued arrival's wait is
   * target-side and shows in the corrected time instead.
   */
  iterationStarted(lagUs: number, fromQueue = false): void {
    this.started++;
    if (!fromQueue) this.scheduleLag.record(lagUs);
  }

  /** An iteration finished; `error` is what it threw, if it failed. */
  iterationEnded(durationUs: number, correctedUs: number, error?: { thrown: unknown }): void {
    this.iterationDuration.record(durationUs);
    this.iterationCorrected.record(correctedUs);
    if (error === undefined) this.completed++;
    else {
      this.failed++;
      countError(this.errors, errorMessage(error.thrown));
    }
  }

  /** An arrival was due but never started; censored at the stop time (a lower bound). */
  iterationDropped(censoredUs: number): void {
    this.dropped++;
    this.iterationCorrected.record(censoredUs);
  }

  /** A started iteration was still running when it was interrupted; censored at that time. */
  iterationInterrupted(censoredUs: number): void {
    this.interrupted++;
    this.iterationCorrected.record(censoredUs);
  }

  /** An arrival found every virtual user busy. */
  arrivalQueued(): void {
    this.queued++;
  }

  /**
   * Running iterations are being interrupted: requests that end with an error from now on were cut
   * off by the engine (their iteration's signal, or the worker closing its pools).
   */
  interrupting(): void {
    this.cutOff = true;
  }

  /** Generation ended with `n` arrivals due in the run (`started + dropped` should equal it). */
  arrivalsDue(n: number): void {
    this.due += n;
  }

  /** Ends the interval: returns its delta and resets every counter. */
  flush(): IntervalDelta {
    const requests: RequestDelta[] = [];
    for (const [key, acc] of this.requests) {
      if (acc.count === 0 && acc.interrupted === 0) continue;
      requests.push({
        key,
        latency: acc.latency.encode(),
        count: acc.count,
        failed: acc.failed,
        interrupted: acc.interrupted,
        statuses: [...acc.statuses],
      });
      acc.latency.reset();
      acc.count = 0;
      acc.failed = 0;
      acc.interrupted = 0;
      acc.statuses.clear();
    }
    const delta: IntervalDelta = {
      requests,
      iterationDuration: this.iterationDuration.encode(),
      iterationCorrected: this.iterationCorrected.encode(),
      scheduleLag: this.scheduleLag.encode(),
      started: this.started,
      completed: this.completed,
      failed: this.failed,
      dropped: this.dropped,
      interrupted: this.interrupted,
      queued: this.queued,
      due: this.due,
      errors: [...this.errors],
    };
    this.iterationDuration.reset();
    this.iterationCorrected.reset();
    this.scheduleLag.reset();
    this.started = this.completed = this.failed = this.dropped = this.interrupted = this.queued = 0;
    this.due = 0;
    this.errors.clear();
    return delta;
  }
}

/** Request metrics of one key (or of all requests), PERF-3. */
export interface RequestStats {
  /** Requests completed or failed (followed redirect hops are not counted). */
  count: number;
  /** Requests with no response or status >= 400. */
  failed: number;
  /**
   * Requests cut off by the engine when their iteration was interrupted (graceful stop ran out).
   * Not counted in `count`, `failed`, `latency` or `statuses`.
   */
  interrupted: number;
  /** `failed / count`, 0 without requests. */
  errorRate: number;
  /** Requests per second over the run's elapsed time. */
  throughput: number;
  /** Request time (`timings.total`: queueing, connect, send, wait, receive) in ms. */
  latency: LatencySummary;
  /** Count per status code; `"0"` = no response. */
  statuses: Record<string, number>;
}

/** Iteration (scenario) metrics, PERF-3. */
export interface IterationStats {
  /**
   * Arrivals due in the run: every planned arrival, or those due by the stop when `signal`
   * stopped it. `started + dropped` always equals it (a shortfall counts as dropped and `missed`).
   */
  scheduled: number;
  started: number;
  /** Finished without throwing. */
  completed: number;
  /** Threw or rejected. */
  failed: number;
  /**
   * Due but never started (every virtual user busy, or the generator fell behind), including
   * `missed`.
   */
  dropped: number;
  /**
   * Due arrivals the engine never accounted for, neither started nor dropped by a worker (an
   * engine fault: always 0 unless something is wrong). Counted in `dropped` and warned about;
   * having no times, they are not in `corrected`.
   */
  missed: number;
  /** Still running when the graceful stop ran out (or the run was stopped). */
  interrupted: number;
  /** Arrivals that had to wait for a free virtual user. */
  queued: number;
  /** `(completed + failed)` per second over the run's elapsed time. */
  throughput: number;
  /** Iteration time from its actual start (service time; subject to coordinated omission). */
  duration: LatencySummary;
  /**
   * Iteration time from its intended start (includes queueing and scheduler lag). Dropped and
   * interrupted iterations are recorded up to the stop time, so with any of those the
   * percentiles are lower bounds (`correctedIsLowerBound`).
   */
  corrected: LatencySummary;
  correctedIsLowerBound: boolean;
  /**
   * Generator lag: actual minus intended start, for arrivals that found a free virtual user
   * (a queued arrival's wait shows in `corrected`, not here).
   */
  scheduleLag: LatencySummary;
}

/** Coordinator-side totals, built from every worker's deltas. */
export class RunMetrics {
  private requests = new Map<string, RequestAcc>();
  private iterationDuration = new Histogram();
  private iterationCorrected = new Histogram();
  private scheduleLag = new Histogram();
  private counts = {
    started: 0,
    completed: 0,
    failed: 0,
    dropped: 0,
    interrupted: 0,
    queued: 0,
    due: 0,
  };
  private errors = new Map<string, number>();

  add(delta: IntervalDelta): void {
    for (const r of delta.requests) {
      let key = r.key;
      if (!this.requests.has(key) && this.requests.size >= MAX_REQUEST_KEYS) key = OTHER_KEY;
      let acc = this.requests.get(key);
      if (acc === undefined) {
        acc = newAcc();
        this.requests.set(key, acc);
      }
      acc.latency.mergeEncoded(r.latency);
      acc.count += r.count;
      acc.failed += r.failed;
      acc.interrupted += r.interrupted;
      for (const [status, n] of r.statuses)
        acc.statuses.set(status, (acc.statuses.get(status) ?? 0) + n);
    }
    this.iterationDuration.mergeEncoded(delta.iterationDuration);
    this.iterationCorrected.mergeEncoded(delta.iterationCorrected);
    this.scheduleLag.mergeEncoded(delta.scheduleLag);
    this.counts.started += delta.started;
    this.counts.completed += delta.completed;
    this.counts.failed += delta.failed;
    this.counts.dropped += delta.dropped;
    this.counts.interrupted += delta.interrupted;
    this.counts.queued += delta.queued;
    this.counts.due += delta.due;
    for (const [message, n] of delta.errors) countError(this.errors, message, n);
  }

  /** Totals of every request key merged. */
  http(elapsedMs: number): RequestStats {
    const all = newAcc();
    for (const acc of this.requests.values()) {
      all.latency.merge(acc.latency.snapshot());
      all.count += acc.count;
      all.failed += acc.failed;
      all.interrupted += acc.interrupted;
      for (const [s, n] of acc.statuses) all.statuses.set(s, (all.statuses.get(s) ?? 0) + n);
    }
    return stats(all, elapsedMs);
  }

  /** Per request key, sorted by key. */
  byRequest(elapsedMs: number): Record<string, RequestStats> {
    const out: Record<string, RequestStats> = {};
    for (const key of [...this.requests.keys()].sort()) {
      out[key] = stats(this.requests.get(key) as RequestAcc, elapsedMs);
    }
    return out;
  }

  /**
   * Iteration totals. `planned` (the arrivals of the whole plan) replaces the due count the workers
   * reported when the run was not stopped early, so a worker that came up short cannot hide it.
   */
  iterations(elapsedMs: number, planned?: number): IterationStats {
    const c = this.counts;
    const scheduled = Math.max(planned ?? c.due, c.started + c.dropped);
    const missed = scheduled - c.started - c.dropped;
    return {
      scheduled,
      started: c.started,
      completed: c.completed,
      failed: c.failed,
      dropped: c.dropped + missed,
      missed,
      interrupted: c.interrupted,
      queued: c.queued,
      throughput: perSecond(c.completed + c.failed, elapsedMs),
      duration: summarize(this.iterationDuration),
      corrected: summarize(this.iterationCorrected),
      correctedIsLowerBound: c.dropped + missed + c.interrupted > 0,
      scheduleLag: summarize(this.scheduleLag),
    };
  }

  /** Distinct iteration error messages, most frequent first. */
  errorList(): { message: string; count: number }[] {
    return [...this.errors]
      .map(([message, count]) => ({ message, count }))
      .sort((a, b) => b.count - a.count || a.message.localeCompare(b.message));
  }
}

function perSecond(n: number, elapsedMs: number): number {
  return elapsedMs > 0 ? (n * 1000) / elapsedMs : 0;
}

function stats(acc: RequestAcc, elapsedMs: number): RequestStats {
  const statuses: Record<string, number> = {};
  for (const s of [...acc.statuses.keys()].sort((a, b) => a - b)) {
    statuses[String(s)] = acc.statuses.get(s) ?? 0;
  }
  return {
    count: acc.count,
    failed: acc.failed,
    interrupted: acc.interrupted,
    errorRate: acc.count === 0 ? 0 : acc.failed / acc.count,
    throughput: perSecond(acc.count, elapsedMs),
    latency: summarize(acc.latency),
    statuses,
  };
}
