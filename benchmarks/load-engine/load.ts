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
import { Histogram, type HistogramSnapshot } from '../../packages/perf/src/histogram.ts';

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
  /** open only: arrivals whose intended time fell inside the measurement window */
  arrivals: number;
  /**
   * open only: in-window arrivals that had not completed by the end of the window (queued or in
   * flight). They are recorded in `corrected` as (window end - intended time), a lower bound.
   */
  unfinished: number;
}

export interface LoadHooks {
  onMeasureStart?: () => void;
  onMeasureEnd?: () => void;
}

/** Wait for `p` or `ms`, whichever comes first, without leaving a timer behind. */
async function settle(p: Promise<unknown>, ms: number): Promise<void> {
  const ac = new AbortController();
  await Promise.race([p, sleep(ms, undefined, { signal: ac.signal }).catch(() => undefined)]);
  ac.abort();
}

export async function runLoad(o: LoadOptions, hooks: LoadHooks = {}): Promise<ThreadResult> {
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
  let arrivals = 0;
  let unfinished = 0;
  const stop: { censorPending?: () => void } = {};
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
    hooks.onMeasureStart?.();
    await sleep(Math.max(0, mEnd - performance.now()));
    measuring = false;
    stopped = true;
    elu = performance.eventLoopUtilization(eluStart).utilization;
    eld.disable();
    hooks.onMeasureEnd?.();
    stop.censorPending?.();
  })();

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
    await settle(Promise.all(users), 5000);
  } else {
    // Samples are selected by INTENDED time inside [mStart, mEnd], so warm-up arrivals are
    // excluded and arrivals that never completed in the window are not silently dropped.
    interface Arrival {
      intended: number;
      censored: boolean;
    }
    const inWindow = (t: number): boolean => t >= mStart && t <= mEnd;
    const censor = (a: Arrival): void => {
      a.censored = true;
      unfinished++;
      corrected.record((mEnd - a.intended) * 1000);
    };
    const interval = 1000 / o.rate;
    let next = performance.now();
    const queue: Arrival[] = [];
    let qHead = 0;
    const active = new Set<Arrival>();
    const finished = new Set<Promise<void>>();
    const launch = (a: Arrival): void => {
      active.add(a);
      const start = performance.now();
      if (inWindow(a.intended)) schedLag.record((Math.min(start, mEnd) - a.intended) * 1000);
      const p = client.send().then(
        (status) => done(a, start, true, status),
        () => done(a, start, false, 0),
      );
      finished.add(p);
      void p.finally(() => finished.delete(p));
    };
    const done = (a: Arrival, start: number, ok: boolean, status: number): void => {
      active.delete(a);
      const end = performance.now();
      if (inWindow(a.intended) && !a.censored) {
        if (end <= mEnd) {
          latency.record((end - start) * 1000);
          corrected.record((end - a.intended) * 1000);
        } else censor(a);
      }
      count(end, ok, status);
      const queued = queue[qHead];
      if (queued !== undefined && !stopped) {
        qHead++;
        launch(queued);
      }
    };
    stop.censorPending = () => {
      for (const a of active) if (inWindow(a.intended) && !a.censored) censor(a);
      for (let i = qHead; i < queue.length; i++) {
        const a = queue[i];
        if (a && inWindow(a.intended)) {
          schedLag.record((mEnd - a.intended) * 1000);
          censor(a);
        }
      }
      // arrivals the (late) scheduler never got to generate before the window closed
      for (; next <= mEnd; next += interval) {
        if (!inWindow(next)) continue;
        arrivals++;
        schedLag.record((mEnd - next) * 1000);
        censor({ intended: next, censored: false });
      }
    };
    const tick = (): void => {
      if (stopped) return;
      const now = performance.now();
      while (next <= now) {
        const a: Arrival = { intended: next, censored: false };
        if (inWindow(next)) arrivals++;
        if (active.size < o.vus) launch(a);
        else {
          queue.push(a);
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
    await settle(Promise.all(finished), 5000);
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
    arrivals,
    unfinished,
  };
}
