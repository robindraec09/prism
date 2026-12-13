import { availableParallelism } from 'node:os';

import type { ResolvedModel } from './define.js';

/**
 * Provisional sizing constants from the P0-12 benchmark (2 vCPUs), to be re-calibrated on
 * 8 cores (P0-22): about 10,000 req/s and 1,000 requests in flight per worker.
 */
export const RATE_PER_WORKER = 10_000;
export const IN_FLIGHT_PER_WORKER = 1_000;
/** Assumed iteration time used to estimate iterations in flight from the rate. */
export const EXPECTED_ITERATION_MS = 100;

/** What one worker runs. */
export interface WorkerShare {
  readonly index: number;
  readonly workers: number;
  /** Arrival rate of the whole run (per second). */
  readonly rate: number;
  /** Arrivals this worker generates: global arrivals `index`, `index + workers`, … */
  readonly arrivals: number;
  readonly vus: number;
  /** Virtual user ids of this worker are `vuIdOffset + 1 … vuIdOffset + vus`. */
  readonly vuIdOffset: number;
}

/**
 * Default worker count (`docs/design/load-engine.md`, Architecture):
 * `clamp(max(ceil(rate / 10,000), ceil(inFlight / 1,000)), 1, cores - 1)`, where in-flight is
 * estimated as `min(vus, rate × 100 ms)`, and never more workers than virtual users.
 */
export function autoWorkers(model: ResolvedModel, cores = availableParallelism()): number {
  const inFlight = Math.min(model.vus, (model.rate * EXPECTED_ITERATION_MS) / 1000);
  const wanted = Math.max(
    Math.ceil(model.rate / RATE_PER_WORKER),
    Math.ceil(inFlight / IN_FLIGHT_PER_WORKER),
  );
  return Math.max(1, Math.min(wanted, cores - 1, model.vus));
}

/** Number of arrivals whose intended offset `j × 1000 / rate` ms is before `durationMs`. */
export function arrivalCount(rate: number, durationMs: number): number {
  const interval = 1000 / rate;
  let n = Math.ceil((durationMs * rate) / 1000);
  while (n > 0 && (n - 1) * interval >= durationMs) n--;
  while (n * interval < durationMs) n++;
  return n;
}

/**
 * Splits a model across `workers`: arrivals are interleaved (worker `i` takes global arrivals
 * `i, i + W, …`, so each runs at `rate / W` and the total is exact) and virtual users are split
 * as evenly as possible. `workers` is capped at the number of virtual users.
 */
export function splitModel(model: ResolvedModel, workers: number): WorkerShare[] {
  const w = Math.max(1, Math.min(workers, model.vus));
  const total = arrivalCount(model.rate, model.durationMs);
  const shares: WorkerShare[] = [];
  let vuIdOffset = 0;
  for (let i = 0; i < w; i++) {
    const vus = Math.floor(model.vus / w) + (i < model.vus % w ? 1 : 0);
    const arrivals = i < total ? Math.floor((total - 1 - i) / w) + 1 : 0;
    shares.push({ index: i, workers: w, rate: model.rate, arrivals, vus, vuIdOffset });
    vuIdOffset += vus;
  }
  return shares;
}

/** Intended start of a worker's `k`-th arrival, in ms after the run's start. */
export function arrivalOffset(share: WorkerShare, k: number): number {
  return ((share.index + k * share.workers) * 1000) / share.rate;
}
