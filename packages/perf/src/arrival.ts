/**
 * Constant-arrival-rate executor: runs one worker's share of the open model in the current
 * thread. All times come from `performance.now()` in this thread and are never compared across
 * threads (`docs/design/load-engine.md`, Timing).
 */
import { performance } from 'node:perf_hooks';
import { setTimeout as sleepFor } from 'node:timers/promises';

import type {
  BodylessRequestOptions,
  GraphQLRequestOptions,
  GraphQLResponsePromise,
  HttpClient,
  RequestOptions,
  ResponsePromise,
} from '@prismtest/api';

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
  /** The user's client, wrapped so every request carries an abort signal (see `iterationClient`). */
  readonly api: HttpClient;
  /**
   * Aborted when an iteration of this user is interrupted; the user is never reused after that,
   * so one controller per user covers every request without a signal of its own that it sends,
   * whichever iteration sent it (P0-29: no controller per iteration unless the scenario asks).
   */
  readonly abort: AbortController;
  /** The iteration this user runs now. */
  current: InFlight | undefined;
  /**
   * Scope of own-signal requests sent while no iteration of this user runs (fire-and-forget work
   * an iteration left behind): created on first use, replaced by the next iteration's scope when
   * that starts. Never the long-lived `abort` (see {@link scopedController}).
   */
  between: AbortController | undefined;
  /**
   * Scopes (iteration or `between` controllers) that own-signal requests still in flight were
   * combined with, with their count. An interrupt aborts them all, so retiring a user aborts every
   * request it has in flight, also those left by earlier iterations. Empty on the common path.
   */
  readonly held: Map<AbortController, number>;
}

interface InFlight {
  readonly intended: number;
  readonly start: number;
  readonly vu: Vu;
  /**
   * The iteration's own controller, created when the scenario first reads `signal`, sleeps or
   * passes a signal of its own to a request, so listeners a scenario adds die with the iteration.
   */
  abort: AbortController | undefined;
  interrupted: boolean;
}

const INTERRUPTED = 'Iteration interrupted: the graceful stop ran out.';

/** The iteration's controller, created on first use (already aborted if the iteration was interrupted). */
function iterationController(it: InFlight): AbortController {
  if (it.abort === undefined) {
    it.abort = new AbortController();
    if (it.interrupted) it.abort.abort(it.vu.abort.signal.reason);
  }
  return it.abort;
}

/**
 * Controller to combine a request's own signal with: its iteration's, or the user's `between`
 * scope when no iteration of it runs. Never the user's long-lived controller: `AbortSignal.any()`
 * registers the combined signal as a dependant of each source, and Node only prunes those after
 * a garbage collection finds the combined signal unreachable, never while a request holds it.
 * With a source that lives for the whole run, dependants grow between collections (one per
 * request; an `expect()` poll makes a fresh signal per attempt) and later `any()` calls on it
 * slow down. A scope lives for one iteration (or one gap between iterations).
 */
function scopedController(vu: Vu): AbortController {
  const it = vu.current;
  if (it !== undefined) return iterationController(it);
  return (vu.between ??= new AbortController());
}

/**
 * How a virtual user's client gets the signals of its requests (see {@link iterationClient}).
 */
export interface RequestSignals {
  /** Signal for a request without a signal of its own; called once per such request. */
  plain(): AbortSignal;
  /**
   * Short-lived controller a request's own signal is combined with; called once per such request,
   * which holds it until {@link RequestSignals.release} is called as the request settles.
   */
  hold(): AbortController;
  /** The request that held `scope` has settled. */
  release(scope: AbortController): void;
}

type Opts = BodylessRequestOptions | RequestOptions | GraphQLRequestOptions | undefined;

/**
 * Sends a request that has its own signal: combined with a held scope (or the scope's signal
 * itself when the request passes exactly that), released when the request settles. The returned
 * promise settles like the request's, so a rejection nobody handles is still reported.
 */
function sendHeld<T extends Opts>(
  opts: T,
  own: AbortSignal,
  signals: RequestSignals,
  send: (o: T) => ResponsePromise,
): ResponsePromise {
  const scope = signals.hold();
  const s = scope.signal;
  let p: ResponsePromise;
  try {
    p = send({ ...opts, signal: own === s ? s : AbortSignal.any([own, s]) } as T);
  } catch (err) {
    signals.release(scope);
    throw err;
  }
  const q = p.finally(() => signals.release(scope));
  return Object.assign(q, {
    json: <J = unknown>() => q.then((res) => res.json<J>()),
    text: () => q.then((res) => res.text()),
  });
}

/** {@link sendHeld} for `graphql()`: the held promise keeps `data()` and `result()` too. */
function graphqlHeld(
  client: HttpClient,
  opts: GraphQLRequestOptions,
  own: AbortSignal,
  signals: RequestSignals,
): GraphQLResponsePromise {
  let inner: GraphQLResponsePromise | undefined;
  const q = sendHeld(opts, own, signals, (x) => (inner = client.graphql(x)));
  // `q` settles after `inner`, with the same response: the readers parse that response.
  return Object.assign(q, {
    data: <D>() => q.then(() => (inner as GraphQLResponsePromise).data<D>()),
    result: <D>() => q.then(() => (inner as GraphQLResponsePromise).result<D>()),
  });
}

/**
 * A virtual user's client: the same pipeline, cookie jar and pools as `client`, but every request
 * (also through clients made with `extend()`) carries an abort signal, so an interrupted
 * iteration aborts its requests in flight. A request without a signal of its own carries
 * `signals.plain()` (one options object per request, nothing else); one with its own signal
 * carries it combined with `signals.hold()`, released when the request settles.
 */
export function iterationClient(client: HttpClient, signals: RequestSignals): HttpClient {
  const plain = <T extends Opts>(o: T): T => ({ ...o, signal: signals.plain() }) as T;
  return {
    request: (url, o) =>
      o?.signal === undefined
        ? client.request(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.request(url, x)),
    get: (url, o) =>
      o?.signal === undefined
        ? client.get(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.get(url, x)),
    head: (url, o) =>
      o?.signal === undefined
        ? client.head(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.head(url, x)),
    post: (url, o) =>
      o?.signal === undefined
        ? client.post(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.post(url, x)),
    put: (url, o) =>
      o?.signal === undefined
        ? client.put(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.put(url, x)),
    patch: (url, o) =>
      o?.signal === undefined
        ? client.patch(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.patch(url, x)),
    delete: (url, o) =>
      o?.signal === undefined
        ? client.delete(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.delete(url, x)),
    options: (url, o) =>
      o?.signal === undefined
        ? client.options(url, plain(o))
        : sendHeld(o, o.signal, signals, (x) => client.options(url, x)),
    graphql: (o) =>
      o.signal === undefined ? client.graphql(plain(o)) : graphqlHeld(client, o, o.signal, signals),
    extend: (more) => iterationClient(client.extend(more), signals),
    get cookies() {
      return client.cookies;
    },
    close: () => client.close(),
  };
}

/**
 * Number of a worker's arrivals whose intended time `t0 + arrivalOffset(share, k)` is at or before
 * `cutoff` (all of them once `cutoff - t0` reaches the duration).
 */
export function arrivalsDue(share: WorkerShare, t0: number, cutoff: number): number {
  if (share.arrivals === 0 || cutoff < t0) return 0;
  const exact = (((cutoff - t0) * share.rate) / 1000 - share.index) / share.workers;
  let k = Math.min(share.arrivals, Math.max(0, Math.floor(exact) + 1));
  // Float rounding: settle on the same comparison the scheduler uses.
  while (k > 0 && t0 + arrivalOffset(share, k - 1) > cutoff) k--;
  while (k < share.arrivals && t0 + arrivalOffset(share, k) <= cutoff) k++;
  return k;
}

/**
 * Generates arrivals at `t0 + arrivalOffset(share, k)` with a timer-driven scheduler (wakes at the
 * next arrival; Node timers have 1 ms granularity), runs each on a free virtual user or queues it,
 * and on stop drops what never started and interrupts what outlives the graceful stop.
 *
 * Invariant: `started + dropped` = {@link ArrivalExecutor.due} (every arrival of the share when
 * the duration ends the run, those due by the stop when {@link ArrivalExecutor.stop} does), and
 * every started iteration ends exactly once as completed, failed or interrupted.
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
  private stopRequested = false;
  private dueCount = 0;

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

  /** Arrivals due in this run, known once generation has ended: `started + dropped`. */
  get due(): number {
    return this.dueCount;
  }

  /**
   * Starts generating; resolves when every iteration has ended or been interrupted. After an
   * earlier {@link ArrivalExecutor.stop} it resolves at once, with no arrival due.
   */
  run(): Promise<void> {
    const done = new Promise<void>((resolve) => {
      this.resolveDone = resolve;
    });
    if (this.stopRequested) {
      this.o.metrics.arrivalsDue(0);
      this.checkDone();
      return done;
    }
    this.t0 = this.now();
    this.generating = true;
    this.endTimer = setTimeout(this.onEnd, this.o.durationMs);
    this.tick();
    return done;
  }

  /**
   * Node timers have whole-ms resolution and can fire up to ~1 ms early against
   * `performance.now()`: wait out the rest, so every planned arrival is due (and none starts
   * before its time) when the duration ends the run.
   */
  private readonly onEnd = (): void => {
    const left = this.t0 + this.o.durationMs - this.now();
    if (left > 0) this.endTimer = setTimeout(this.onEnd, Math.ceil(left));
    else this.endGeneration(this.t0 + this.o.durationMs);
  };

  /**
   * Ends generation now (the run's `signal`). Arrivals due by now are still generated (late,
   * which their schedule lag shows); those that find no free virtual user are dropped with the
   * queue. Running iterations then get the graceful stop. Called before
   * {@link ArrivalExecutor.run}, it makes `run()` end at once.
   */
  stop(): void {
    if (this.generating) this.endGeneration(Number.NEGATIVE_INFINITY);
    else if (this.resolveDone === undefined) this.stopRequested = true;
  }

  /**
   * Generation ends: every arrival due by `max(now, minCutoff)` is generated (with the end of the
   * duration as `minCutoff`, that is every arrival of the share), then the queue is dropped.
   */
  private endGeneration(minCutoff: number): void {
    clearTimeout(this.tickTimer);
    clearTimeout(this.endTimer);
    const stopAt = this.now();
    const { share, metrics } = this.o;
    this.dueCount = arrivalsDue(share, this.t0, Math.max(stopAt, minCutoff));
    for (; this.next < this.dueCount; this.next++) {
      this.arrive(this.t0 + arrivalOffset(share, this.next));
    }
    // A user whose iteration ended in this event-loop turn is idle, but the drain it scheduled
    // runs only on the next turn, after generation has ended (P0-26b): start the queue on idle
    // users now, so only arrivals that find every user busy are dropped.
    this.startQueued();
    this.generating = false;
    for (; this.qHead < this.queue.length; this.qHead++) {
      metrics.iterationDropped((stopAt - (this.queue[this.qHead] ?? stopAt)) * 1000);
    }
    metrics.arrivalsDue(this.dueCount);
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
      const reason = new Error(INTERRUPTED);
      it.abort?.abort(reason);
      it.vu.abort.abort(reason);
      // Own-signal requests still in flight, from this iteration or earlier ones.
      for (const scope of it.vu.held.keys()) scope.abort(reason);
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
    if (this.next >= share.arrivals) return; // the end timer ends the run
    const wait = this.t0 + arrivalOffset(share, this.next) - this.now();
    this.tickTimer = setTimeout(this.tick, Math.max(0, wait));
  };

  private acquire(): Vu | undefined {
    const vu = this.idle.pop();
    if (vu !== undefined || this.created >= this.o.share.vus) return vu;
    this.created++;
    const user = { id: this.o.share.vuIdOffset + this.created, iterations: 0, state: {} };
    const client = this.o.newClient();
    const created: Vu = {
      user,
      api: iterationClient(client, {
        plain: () => created.abort.signal,
        hold: () => {
          const scope = scopedController(created);
          created.held.set(scope, (created.held.get(scope) ?? 0) + 1);
          return scope;
        },
        release: (scope) => {
          const n = created.held.get(scope) ?? 0;
          if (n > 1) created.held.set(scope, n - 1);
          else created.held.delete(scope);
        },
      }),
      abort: new AbortController(),
      current: undefined,
      between: undefined,
      held: new Map(),
    };
    return created;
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
    const it: InFlight = { intended, start, vu, abort: undefined, interrupted: false };
    this.inFlight.add(it);
    vu.current = it;
    // The gap's scope stays reachable through `held` while requests combined with it run.
    vu.between = undefined;
    const data = this.o.data;
    const context: ScenarioContext<TData> = {
      api: vu.api,
      vu: vu.user as VirtualUser,
      data: data === undefined ? undefined : data[(vu.user.id - 1) % data.length],
      // An own enumerable getter, so spreading or destructuring the context still works.
      get signal() {
        return iterationController(it).signal;
      },
      sleep: (d: Duration) =>
        sleepFor(parseDuration(d, 'sleep()'), undefined, {
          signal: iterationController(it).signal,
        }),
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
    it.vu.current = undefined;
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
    if (!this.generating) return; // generation's end started or dropped the queue
    this.startQueued();
    if (this.qHead > 4096 && this.qHead * 2 > this.queue.length) {
      this.queue.splice(0, this.qHead);
      this.qHead = 0;
    }
  };

  /** Starts queued arrivals, oldest first, on idle users until one of them runs out. */
  private startQueued(): void {
    while (this.qHead < this.queue.length) {
      const vu = this.idle.pop();
      if (vu === undefined) break;
      this.start(vu, this.queue[this.qHead++] ?? this.now(), true);
    }
  }
}
