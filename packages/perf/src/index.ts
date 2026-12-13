/**
 * `@prismtest/perf`: Prism's load engine. Load scenarios are TypeScript functions that use the
 * same HTTP engine as API tests (`@prismtest/api`); a coordinator runs them on worker threads,
 * merges HDR-style latency histograms and warns when the load generator itself saturates.
 *
 * @example
 * ```ts
 * // checkout.load.ts
 * import { loadTest } from '@prismtest/perf';
 *
 * export default loadTest({
 *   http: { baseURL: 'http://localhost:3000' },
 *   model: { type: 'constant-arrival-rate', rate: 100, duration: '30s', vus: 50 },
 *   scenario: async ({ api }) => {
 *     await api.get('/health', { name: 'health' });
 *   },
 * });
 *
 * // run.ts
 * import { runLoadTest } from '@prismtest/perf';
 *
 * const result = await runLoadTest(new URL('./checkout.load.ts', import.meta.url));
 * console.log(result.requests['health']?.latency.p95Ms, result.warnings);
 * ```
 *
 * @packageDocumentation
 */

export {
  isLoadTest,
  loadTest,
  type ConstantArrivalRate,
  type LoadModel,
  type LoadTest,
  type LoadTestOptions,
  type ResolvedModel,
  type Scenario,
  type ScenarioContext,
  type VirtualUser,
} from './define.js';
export { parseDuration, type Duration } from './duration.js';
export {
  COUNTS_LENGTH,
  Histogram,
  summarize,
  type EncodedHistogram,
  type HistogramSnapshot,
  type LatencySummary,
} from './histogram.js';
export type { IterationStats, RequestStats } from './metrics.js';
export { runLoadTest, type LoadResult, type RunLoadTestOptions } from './run.js';
export {
  DEFAULT_SATURATION,
  type SaturationKind,
  type SaturationThresholds,
  type SaturationWarning,
  type WorkerHealth,
} from './saturation.js';
