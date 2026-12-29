/** Messages between the coordinator (main thread) and load-engine workers. */
import type { ResolvedModel } from './define.js';
import type { IntervalDelta } from './metrics.js';
import type { WorkerShare } from './plan.js';

/** `workerData` of a load-engine worker. */
export interface WorkerInit {
  readonly moduleUrl: string;
  readonly exportName: string;
  readonly model: ResolvedModel;
  readonly share: WorkerShare;
  readonly intervalMs: number;
  /** The most cookie pairs this thread's registry keeps (`maxCookiePairs`, P0-35). */
  readonly maxCookiePairs: number;
}

/** One worker's health over an interval (see `saturation.ts`). */
export interface IntervalHealth {
  readonly elu: number;
  readonly eventLoopDelayP99Ms: number;
  /**
   * p99 of actual minus intended start of the arrivals that found a free virtual user in the
   * interval (queued and dropped arrivals carry no lag); `NaN` when there were none.
   */
  readonly scheduleLagP99Ms: number;
}

export type WorkerMessage =
  | { readonly type: 'ready' }
  | {
      readonly type: 'interval' | 'done';
      /** ms since this worker received `start` (its own clock). */
      readonly atMs: number;
      readonly delta: IntervalDelta;
      readonly health: IntervalHealth;
      /**
       * Set, to the cap, on the first message after this thread's cookie registry refused a new
       * pair because it holds `maxCookiePairs` (P0-35); absent otherwise. The coordinator warns
       * once per run.
       */
      readonly cookieCap?: number;
    }
  | { readonly type: 'error'; readonly message: string };

export type HostMessage = { readonly type: 'start' } | { readonly type: 'stop' };
