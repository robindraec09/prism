/**
 * Constant-arrival-rate executor: runs one worker's share of the open model in the current
 * thread. All times come from `performance.now()` in this thread and are never compared across
 * threads (`docs/design/load-engine.md`, Timing).
 */
import { performance } from 'node:perf_hooks';
import { setTimeout as sleepFor } from 'node:timers/promises';

import type { HttpClient } from '@prismtest/api';

import type { Scenario, ScenarioContext, VirtualUser } from './define.js';
import { parseDuration, type Duration } from './duration.js';
import type { ThreadMetrics } from './metrics.js';
import { arrivalOffset, type WorkerShare } from './plan.js';

export interface ExecutorOptions<TData> {
  readonly share: WorkerShare;
  readonly durationMs: number;
  readonly gracefulStopMs: number;
  readonly scenario: Scenario<TData>;
  /** Creates a virtual user's client (called once per user, when it is first needed). */
  readonly newClient: () => HttpClient;
  readonly data?: readonly TData[] | undefined;
  readonly metrics: ThreadMetrics;
  /** Clock in ms; defaults to `performance.now`. */
  readonly now?: () => number;
}

interface Vu {
  readonly user: {
    readonly id: number;
    iterations: number;
    readonly state: Record<string, unknown>;
  };
  readonly api: HttpClient;
  readonly abort: AbortController;
}

interface InFlight {
  readonly intended: number;
  readonly start: number;
  readonly vu: Vu;
  interrupted: boolean;
}

/**
 * Generates arrivals at `t0 + arrivalOffset(share, k)` with a timer-driven scheduler (wakes at the
 * next arrival; Node timers have 1 ms granularity), runs each on a free virtual user or queues it,
 * and on stop drops what never started and interrupts what outlives the graceful stop.
 *
 * Invariant: `started + dropped` = arrivals due before the stop, and every started iteration
 * ends exactly once as completed, failed or interrupted.
 */
export class ArrivalExecutor<TData> {
  private readonly o: ExecutorOptions<TData>;
  private readonly now: () => number;
  private t0 = 0;
  private next = 0;
  private generating = false;
  private readonly idle: Vu[] = [];
  private created = 0;
  private readonly queue: number[] = [];
  private qHead = 0;
  private readonly inFlight = new Set<InFlight>();
  private tickTimer: ReturnType<typeof setTimeout> | undefined;
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private drainImmediate: ReturnType<typeof setImmediate> | undefined;
  private resolveDone: (() => void) | undefined;
  private finished = false;

  constructor(options: ExecutorOptions<TData>) {
    this.o = options;
    this.now = options.now ?? (() => performance.now());
  }

  /** Iterations running now. */
  get active(): number {
    return this.inFlight.size;
  }

  /** Arrivals waiting for a free virtual user. */
  get queued(): number {
    return this.queue.length - this.qHead;
  }

  /** Starts generating; resolves when every iteration has ended or been interrupted. */
  run(): Promise<void> {
    const done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
    this.t0 = this.now();
    this.generating = true;
    this.endTimer = setTimeout(() => this.stop(), this.o.durationMs);
    this.tick();
    return done;
  }

  /**
   * Ends generation now (also called when the duration is over). Arrivals already due are still
   * generated (late, which their schedule lag shows: the end timer can fire before the scheduler's
   * last tick); those that find no free virtual user are dropped with the queue. Running
   * iterations then get the graceful stop.
   */
  stop(): void {
    if (!this.generating) return;
    clearTimeout(this.tickTimer);
    clearTimeout(this.endTimer);
    const stopAt = this.now();
    const { share, metrics } = this.o;
    for (; this.next < share.arrivals; this.next++) {
      const intended = this.t0 + arrivalOffset(share, this.next);
      if (intended > stopAt) break;
      this.arrive(intended);
    }
    this.generating = false;
    for (; this.qHead < this.queue.length; this.qHead++) {
      metrics.iterationDropped((stopAt - (this.queue[this.qHead] ?? stopAt)) * 1000);
    }
    this.queue.length = 0;
    this.qHead = 0;
    if (this.inFlight.size > 0) {
      this.graceTimer = setTimeout(() => this.interrupt(), this.o.gracefulStopMs);
    }
    this.checkDone();
  }

  private interrupt(): void {
    const at = this.now();
    for (const it of this.inFlight) {
      it.interrupted = true;
      this.o.metrics.iterationInterrupted((at - it.intended) * 1000);
      it.vu.abort.abort(new Error('Iteration interrupted: the graceful stop ran out.'));
    }
    this.inFlight.clear();
    this.checkDone();
  }

  private checkDone(): void {
    if (this.finished || this.generating || this.inFlight.size > 0) return;
    this.finished = true;
    clearTimeout(this.graceTimer);
    clearImmediate(this.drainImmediate);
    this.resolveDone?.();
  }

  private readonly tick = (): void => {
    this.tickTimer = undefined;
    if (!this.generating) return;
    const { share } = this.o;
    const now = this.now();
    while (this.next < share.arrivals) {
      const intended = this.t0 + arrivalOffset(share, this.next);
      if (intended > now) break;
      this.next++;
      this.arrive(intended);
    }
    if (this.next >= share.arrivals) return; // the end timer stops the run
    const wait = this.t0 + arrivalOffset(share, this.next) - this.now();
    this.tickTimer = setTimeout(this.tick, Math.max(0, wait));
  };

  private acquire(): Vu | undefined {
    const vu = this.idle.pop();
    if (vu !== undefined || this.created >= this.o.share.vus) return vu;
    this.created++;
    return {
      user: { id: this.o.share.vuIdOffset + this.created, iterations: 0, state: {} },
      api: this.o.newClient(),
      abort: new AbortController(),
    };
  }

  private arrive(intended: number): void {
    // First come, first served: behind earlier arrivals still waiting for the drain.
    const vu = this.qHead < this.queue.length ? undefined : this.acquire();
    if (vu === undefined) {
      this.queue.push(intended);
      this.o.metrics.arrivalQueued();
      return;
    }
    this.start(vu, intended, false);
  }

  private start(vu: Vu, intended: number, fromQueue: boolean): void {
    const start = this.now();
    this.o.metrics.iterationStarted((start - intended) * 1000, fromQueue);
    const it: InFlight = { intended, start, vu, interrupted: false };
    this.inFlight.add(it);
    const data = this.o.data;
    const signal = vu.abort.signal;
    const context: ScenarioContext<TData> = {
      api: vu.api,
      vu: vu.user as VirtualUser,
      data: data === undefined ? undefined : data[(vu.user.id - 1) % data.length],
      signal,
      sleep: (d: Duration) => sleepFor(parseDuration(d, 'sleep()'), undefined, { signal }),
    };
    let p: Promise<void> | void;
    try {
      p = this.o.scenario(context);
    } catch (err) {
      p = Promise.reject(err as Error);
    }
    Promise.resolve(p).then(
      () => this.end(it, undefined),
      (thrown: unknown) => this.end(it, { thrown }),
    );
  }

  private end(it: InFlight, error: { thrown: unknown } | undefined): void {
    if (it.interrupted) return; // already counted; its user is not reused
    this.inFlight.delete(it);
    const end = this.now();
    this.o.metrics.iterationEnded((end - it.start) * 1000, (end - it.intended) * 1000, error);
    it.vu.user.iterations++;
    this.idle.push(it.vu);
    if (this.qHead < this.queue.length && this.drainImmediate === undefined) {
      // Queued arrivals start from a new event-loop turn, never from this promise callback:
      // a chain of iterations started from microtasks would starve the timers (the end of the
      // run and the health samples) for as long as the queue lasts.
      this.drainImmediate = setImmediate(this.drain);
    }
    this.checkDone();
  }

  private readonly drain = (): void => {
    this.drainImmediate = undefined;
    while (this.generating && this.qHead < this.queue.length) {
      const vu = this.idle.pop();
      if (vu === undefined) break;
      this.start(vu, this.queue[this.qHead++] ?? this.now(), true);
    }
    if (this.qHead > 4096 && this.qHead * 2 > this.queue.length) {
      this.queue.splice(0, this.qHead);
      this.qHead = 0;
    }
  };
}
