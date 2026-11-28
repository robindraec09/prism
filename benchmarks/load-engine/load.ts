/**
 * Runs one load model inside the current thread (main thread or a worker) and returns raw
 * histograms and counters. All timing uses performance.now() (monotonic, sub-microsecond).
 *
 * closed: `vus` virtual users, each loops request -> optional think time -> request.
 *         Latency = response end - request start. This model is subject to coordinated omission:
 *         when the target stalls, users stop sending, so the stall shows up as few slow samples.
 * open:   requests start on a fixed schedule (`rate` req/s) regardless of responses, with at most
 *         `vus` in flight; extra arrivals wait in a queue. Two latencies are recorded:
 *         - service   = response end - actual send time (what a naive tool reports)
 *         - corrected = response end - intended send time (includes scheduling lag and queueing,
 *                       i.e. what a real user arriving on schedule would have seen).
 *         schedLag    = actual send time - intended send time.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient, type ClientKind } from './clients.ts';
import { Histogram, type HistogramSnapshot } from './histogram.ts';

const ELD_RESOLUTION_MS = 10;

export interface LoadOptions {
  client: ClientKind;
  url: string;
  model: 'closed' | 'open';
  /** closed: virtual users; open: max requests in flight */
  vus: number;
  /** closed only: think time between iterations, ms */
  thinkMs: number;
  /** open only: arrival rate for this thread, req/s */
  rate: number;
  /**
   * open only: 'timer' wakes the scheduler with setTimeout(1) (>= 1 ms granularity, cheap);
   * 'hybrid' spins with setImmediate when the next arrival is < 2 ms away (precise, but keeps the
   * event loop busy, which hides saturation from ELU).
   */
  sched: 'timer' | 'hybrid';
  warmupMs: number;
  durationMs: number;
}

export interface ThreadResult {
  latency: HistogramSnapshot;
  corrected: HistogramSnapshot;
  schedLag: HistogramSnapshot;
  requests: number;
  errors: number;
  non2xx: number;
  perSecond: number[];
  measuredMs: number;
  elu: number;
  eldP99Ms: number;
  eldMaxMs: number;
  maxQueue: number;
}

export async function runLoad(o: LoadOptions): Promise<ThreadResult> {
  const client = createClient(o.client, o.url, Math.max(1, o.vus));
  const latency = new Histogram();
  const corrected = new Histogram();
  const schedLag = new Histogram();
  const eld = monitorEventLoopDelay({ resolution: ELD_RESOLUTION_MS });
  let requests = 0;
  let errors = 0;
  let non2xx = 0;
  let measuring = false;
  let stopped = false;
  let maxQueue = 0;
  const perSecond: number[] = [];

  // Measurement window: starts when the warm-up timer actually fires (it can fire late on a
  // saturated loop) and lasts exactly durationMs from then.
  let mStart = Number.POSITIVE_INFINITY;
  let mEnd = Number.POSITIVE_INFINITY;
  let eluStart = performance.eventLoopUtilization();
  let elu = 0;
  // Enabled from the start and only reset when measuring begins: the first sample after enable()
  // is measured from an older timestamp and would show a bogus multi-second delay.
  eld.enable();

  const count = (end: number, ok: boolean, status: number): void => {
    if (!measuring || end > mEnd || end < mStart) return;
    requests++;
    if (!ok) errors++;
    else if (status < 200 || status >= 300) non2xx++;
    const s = Math.floor((end - mStart) / 1000);
    perSecond[s] = (perSecond[s] ?? 0) + 1;
  };

  const phases = (async () => {
    await sleep(o.warmupMs);
    mStart = performance.now();
    mEnd = mStart + o.durationMs;
    latency.reset();
    corrected.reset();
    schedLag.reset();
    maxQueue = 0;
    eluStart = performance.eventLoopUtilization();
    eld.reset();
    measuring = true;
    await sleep(Math.max(0, mEnd - performance.now()));
    measuring = false;
    stopped = true;
    elu = performance.eventLoopUtilization(eluStart).utilization;
    eld.disable();
  })();

  const inflight = new Set<Promise<void>>();

  if (o.model === 'closed') {
    const vu = async (i: number): Promise<void> => {
      // stagger starts across one think period so users do not move in lockstep
      if (o.thinkMs > 0) await sleep((i * o.thinkMs) / o.vus);
      while (!stopped) {
        const start = performance.now();
        let ok = true;
        let status = 0;
        try {
          status = await client.send();
        } catch {
          ok = false;
        }
        const end = performance.now();
        if (measuring && end <= mEnd) latency.record((end - start) * 1000);
        count(end, ok, status);
        if (o.thinkMs > 0 && !stopped) await sleep(o.thinkMs);
      }
    };
    const users = Array.from({ length: o.vus }, (_, i) => vu(i));
    await phases;
    await Promise.race([Promise.all(users), sleep(5000)]);
  } else {
    const interval = 1000 / o.rate;
    let next = performance.now();
    let active = 0;
    const queue: number[] = [];
    let qHead = 0;
    const launch = (intended: number): void => {
      active++;
      const start = performance.now();
      if (measuring) schedLag.record((start - intended) * 1000);
      const p = client.send().then(
        (status) => done(intended, start, true, status),
        () => done(intended, start, false, 0),
      );
      inflight.add(p);
      void p.finally(() => inflight.delete(p));
    };
    const done = (intended: number, start: number, ok: boolean, status: number): void => {
      active--;
      const end = performance.now();
      if (measuring && end <= mEnd) {
        latency.record((end - start) * 1000);
        corrected.record((end - intended) * 1000);
      }
      count(end, ok, status);
      const queued = queue[qHead];
      if (queued !== undefined && !stopped) {
        qHead++;
        launch(queued);
      }
    };
    const tick = (): void => {
      if (stopped) return;
      const now = performance.now();
      while (next <= now) {
        if (active < o.vus) launch(next);
        else {
          queue.push(next);
          const q = queue.length - qHead;
          if (measuring && q > maxQueue) maxQueue = q;
        }
        next += interval;
      }
      if (qHead > 65536) {
        queue.splice(0, qHead);
        qHead = 0;
      }
      const wait = next - performance.now();
      if (o.sched === 'hybrid' && wait < 2) setImmediate(tick);
      else setTimeout(tick, o.sched === 'hybrid' ? wait - 1 : 1);
    };
    tick();
    await phases;
    await Promise.race([Promise.all(inflight), sleep(5000)]);
  }

  client.close();
  return {
    latency: latency.snapshot(),
    corrected: corrected.snapshot(),
    schedLag: schedLag.snapshot(),
    requests,
    errors,
    non2xx,
    perSecond: Array.from({ length: Math.ceil(o.durationMs / 1000) }, (_, i) => perSecond[i] ?? 0),
    measuredMs: o.durationMs,
    elu,
    // the histogram holds timer-to-timer intervals; subtract the sampling resolution
    eldP99Ms: Math.max(0, eld.percentile(99) / 1e6 - ELD_RESOLUTION_MS),
    eldMaxMs: Math.max(0, eld.max / 1e6 - ELD_RESOLUTION_MS),
    maxQueue,
  };
}
