import type { HttpClient, HttpClientOptions } from '@prismtest/api';

import { parseDuration, type Duration } from './duration.js';

/**
 * Open model: iterations start at a fixed rate whether or not earlier ones have finished (the
 * model `docs/design/load-engine.md` recommends for latency, since it is not subject to
 * coordinated omission). At most `vus` iterations run at once; an arrival that finds every
 * virtual user busy waits in a queue and its wait counts in the corrected latency.
 *
 * @example
 * ```ts
 * const model: ConstantArrivalRate = {
 *   type: 'constant-arrival-rate',
 *   rate: 500, // iterations per second, whole run
 *   duration: '2m',
 *   vus: 200, // at most 200 iterations in flight
 * };
 * ```
 */
export interface ConstantArrivalRate {
  readonly type: 'constant-arrival-rate';
  /** Iterations started per second, across all workers. */
  readonly rate: number;
  /** How long arrivals are generated. */
  readonly duration: Duration;
  /** Virtual users: the most iterations in flight at once, split across workers. */
  readonly vus: number;
  /**
   * After `duration`, how long iterations still running may take to finish before they are
   * interrupted. Default 30 s.
   */
  readonly gracefulStop?: Duration;
}

/**
 * A load model. P0-26 ships `constant-arrival-rate`; constant VUs, ramps and stages follow
 * (PERF-2).
 */
export type LoadModel = ConstantArrivalRate;

/**
 * One virtual user. It keeps its HTTP client (and so its cookie session) and `state` across the
 * iterations it runs.
 */
export interface VirtualUser {
  /** 1-based and unique across workers. */
  readonly id: number;
  /** Iterations this user started before the current one. */
  readonly iterations: number;
  /** Free-form per-user state, kept across iterations (for example a login token). */
  readonly state: Record<string, unknown>;
}

/**
 * What a scenario receives for each iteration.
 *
 * @example
 * ```ts
 * scenario: async ({ api, vu, data, sleep }) => {
 *   if (vu.iterations === 0) await api.post('/login', { form: data });
 *   await api.get('/catalog', { name: 'catalog' });
 *   await sleep(500); // think time
 * }
 * ```
 */
export interface ScenarioContext<TData> {
  /**
   * This virtual user's HTTP client (`@prismtest/api`), with its own cookie jar. Response bodies
   * are discarded by default (`responseBody: 'discard'`); pass `responseBody: 'buffer'` on a
   * request whose body the scenario reads.
   */
  readonly api: HttpClient;
  readonly vu: VirtualUser;
  /** This user's row of `data`: `data[(vu.id - 1) % data.length]`, or `undefined` without data. */
  readonly data: TData | undefined;
  /**
   * Aborted when the iteration is interrupted (graceful stop elapsed or the run was stopped), or
   * when a later iteration of the same user is interrupted while requests that passed their own
   * signal in this iteration are still in flight: an interrupted user's requests are all aborted.
   */
  readonly signal: AbortSignal;
  /** Think time: waits `duration`, rejecting early if `signal` aborts. */
  sleep(duration: Duration): Promise<void>;
}

/** The code one iteration runs. A thrown error or rejection counts the iteration as failed. */
export type Scenario<TData> = (context: ScenarioContext<TData>) => Promise<void> | void;

/**
 * Options of {@link loadTest}.
 */
export interface LoadTestOptions<TData = unknown> {
  /** Name for reports; defaults to the module file name. */
  readonly name?: string;
  readonly scenario: Scenario<TData>;
  readonly model: LoadModel;
  /**
   * Options for each worker's root HTTP client. The engine adds `responseBody: 'discard'` (unless
   * set here), its own metrics hook and, unless `agents` is set, keep-alive pools sized for the
   * worker's virtual users. Each virtual user gets `extend({ cookies: true })` of that client.
   */
  readonly http?: HttpClientOptions;
  /** Per-user data rows (PERF-1); user `n` gets row `(n - 1) % data.length`. */
  readonly data?: readonly TData[];
  /**
   * Worker threads. Default: from the rate and virtual users (see `docs/design/load-engine.md`),
   * between 1 and `os.availableParallelism() - 1`.
   */
  readonly workers?: number;
  /**
   * The most cookie `name=value` pairs each worker thread keeps for masking (P0-35). Every cookie
   * a virtual user's jar stores is registered as a pair, so `sid=7` in report text shows as
   * `sid=***`; past the cap, new cookies are masked only where they are structured data (cookie
   * objects, `Cookie` and `Set-Cookie` headers), and the run emits one Node.js warning with code
   * `PRISM_COOKIE_PAIR_CAP`. Raise it when one thread's virtual users receive more distinct
   * cookies; memory grows with it. A whole number >= 1. `runLoadTest`'s option of the same name
   * overrides it. Default: 10,000.
   *
   * @example
   * ```ts
   * loadTest({ model, scenario, maxCookiePairs: 50_000 });
   * ```
   */
  readonly maxCookiePairs?: number;
}

/** Default of `maxCookiePairs`: the same as the test runner's (core's registry default). */
export const DEFAULT_MAX_COOKIE_PAIRS = 10_000;

/** Checks a `maxCookiePairs` value: a whole number >= 1, as the test runner requires. */
export function checkMaxCookiePairs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(
      `maxCookiePairs must be a whole number >= 1, but got ${String(value)}. For example maxCookiePairs: 50_000 when virtual users receive more cookies.`,
    );
  }
  return value;
}

const BRAND: unique symbol = Symbol.for('prismtest.perf.loadTest') as never;

/** A load test definition made by {@link loadTest}. */
export interface LoadTest<TData = unknown> {
  readonly [BRAND]: true;
  readonly options: Readonly<LoadTestOptions<TData>>;
}

/** A model with every duration in milliseconds and defaults applied. */
export interface ResolvedModel {
  readonly type: 'constant-arrival-rate';
  readonly rate: number;
  readonly durationMs: number;
  readonly vus: number;
  readonly gracefulStopMs: number;
}

const DEFAULT_GRACEFUL_STOP_MS = 30_000;
/** Longest timer Node.js supports (2^31 - 1 ms, about 24.8 days); longer ones fire at once. */
export const MAX_DURATION_MS = 2 ** 31 - 1;

function checkTimer(ms: number, what: string): number {
  if (ms > MAX_DURATION_MS) {
    throw new RangeError(
      `${what} must be at most ${MAX_DURATION_MS} ms (about 24.8 days, the longest Node.js timer), but got ${ms} ms.`,
    );
  }
  return ms;
}

/** Validates a model and converts its durations to milliseconds. */
export function resolveModel(model: LoadModel): ResolvedModel {
  if (typeof model !== 'object' || model === null) {
    throw new TypeError(
      'loadTest() needs a `model`, for example { type: "constant-arrival-rate", rate: 100, duration: "1m", vus: 50 }.',
    );
  }
  if (model.type !== 'constant-arrival-rate') {
    throw new TypeError(
      `Unknown load model type ${JSON.stringify((model as { type?: unknown }).type)}. Supported: "constant-arrival-rate".`,
    );
  }
  if (typeof model.rate !== 'number' || !Number.isFinite(model.rate) || model.rate <= 0) {
    throw new RangeError(
      `model.rate must be a number of iterations per second > 0, but got ${String(model.rate)}.`,
    );
  }
  if (!Number.isSafeInteger(model.vus) || model.vus < 1) {
    throw new RangeError(`model.vus must be an integer >= 1, but got ${String(model.vus)}.`);
  }
  const durationMs = checkTimer(parseDuration(model.duration, 'model.duration'), 'model.duration');
  if (durationMs <= 0) throw new RangeError('model.duration must be greater than 0.');
  return {
    type: model.type,
    rate: model.rate,
    durationMs,
    vus: model.vus,
    gracefulStopMs:
      model.gracefulStop === undefined
        ? DEFAULT_GRACEFUL_STOP_MS
        : checkTimer(parseDuration(model.gracefulStop, 'model.gracefulStop'), 'model.gracefulStop'),
  };
}

/**
 * Defines a load test (PERF-1). Export it from a module and run that module with
 * {@link runLoadTest}: the coordinator and every worker thread import the module, so the scenario,
 * its data and its imports (API flows shared with API tests) need no serialisation. Keep the
 * module's top level free of side effects; it runs once per thread.
 *
 * @example
 * ```ts
 * // checkout.load.ts
 * import { loadTest } from '@prismtest/perf';
 *
 * export default loadTest({
 *   http: { baseURL: process.env.BASE_URL },
 *   model: { type: 'constant-arrival-rate', rate: 200, duration: '1m', vus: 100 },
 *   scenario: async ({ api }) => {
 *     await api.get('/products', { name: 'products' });
 *     await api.post('/cart', { name: 'add to cart', json: { sku: 'TSHIRT-M' } });
 *   },
 * });
 * ```
 */
export function loadTest<TData = unknown>(options: LoadTestOptions<TData>): LoadTest<TData> {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('loadTest() needs an options object.');
  }
  if (typeof options.scenario !== 'function') {
    throw new TypeError('loadTest() needs a `scenario` function.');
  }
  resolveModel(options.model);
  if (
    options.workers !== undefined &&
    (!Number.isSafeInteger(options.workers) || options.workers < 1)
  ) {
    throw new RangeError(`workers must be an integer >= 1, but got ${String(options.workers)}.`);
  }
  if (options.maxCookiePairs !== undefined) checkMaxCookiePairs(options.maxCookiePairs);
  if (options.data !== undefined && (!Array.isArray(options.data) || options.data.length === 0)) {
    throw new TypeError('`data` must be a non-empty array when given.');
  }
  return Object.freeze({ [BRAND]: true as const, options: Object.freeze({ ...options }) });
}

/**
 * `true` for a value made by {@link loadTest}, also from another copy of this package.
 *
 * @example
 * ```ts
 * if (!isLoadTest(mod.default)) throw new Error('not a load test');
 * ```
 */
export function isLoadTest(value: unknown): value is LoadTest {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[BRAND] === true
  );
}
