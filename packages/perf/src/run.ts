/**
 * Coordinator (main thread). It never sends requests: it imports the load test module for the
 * plan, starts the workers, merges their interval deltas, watches saturation and builds the
 * result (`docs/design/load-engine.md`, Architecture).
 */
import { basename, resolve as resolvePath } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import {
  checkMaxCookiePairs,
  DEFAULT_MAX_COOKIE_PAIRS,
  isLoadTest,
  resolveModel,
  type LoadTest,
  type ResolvedModel,
} from './define.js';
import type { HostMessage, WorkerInit, WorkerMessage } from './messages.js';
import { RunMetrics, type IterationStats, type RequestStats } from './metrics.js';
import { autoWorkers, splitModel } from './plan.js';
import {
  SaturationMonitor,
  type SaturationThresholds,
  type SaturationWarning,
  type WorkerHealth,
} from './saturation.js';

/** Options of {@link runLoadTest}. */
export interface RunLoadTestOptions {
  /** Which export of the module holds the `loadTest()`. Default `'default'`. */
  readonly exportName?: string;
  /** Worker threads; overrides the load test's `workers` and the automatic count. */
  readonly workers?: number;
  /**
   * Stops the run early: arrivals end, running iterations get the graceful stop. Aborted before
   * every worker is ready (or already aborted), the workers are terminated at once and the run
   * resolves as stopped with nothing scheduled (`elapsedMs` 0, every count 0).
   */
  readonly signal?: AbortSignal;
  /** Called as soon as a saturation warning is raised (they are also in the result). */
  readonly onWarning?: (warning: SaturationWarning) => void;
  /** Override saturation thresholds (defaults: {@link DEFAULT_SATURATION}). */
  readonly saturation?: Partial<SaturationThresholds>;
  /** Metrics and saturation interval in ms. Default 1000. */
  readonly intervalMs?: number;
  /**
   * Extra Node.js flags for the worker threads. Flags Node.js rejects in workers (V8 and
   * per-process flags such as `--max-old-space-size` or `--title`) make the run reject; the same
   * flags inherited from the host process are left out of the workers' flags instead.
   */
  readonly execArgv?: readonly string[];
  /**
   * The most cookie `name=value` pairs each worker thread keeps for masking; overrides the load
   * test's `maxCookiePairs` (see `LoadTestOptions.maxCookiePairs`). The first thread that reaches
   * it makes the run emit one Node.js warning, code `PRISM_COOKIE_PAIR_CAP`
   * (`COOKIE_PAIR_CAP_WARNING_CODE` from `@prismtest/core`). A whole number >= 1. Default: 10,000.
   */
  readonly maxCookiePairs?: number;
}

/** The outcome of {@link runLoadTest} (PERF-3). Latencies are in milliseconds. */
export interface LoadResult {
  readonly name: string;
  readonly model: ResolvedModel;
  readonly workers: number;
  /** From the start signal to the last worker's end, coordinator clock. */
  readonly elapsedMs: number;
  /** `true` when the run was stopped through `signal`. */
  readonly stopped: boolean;
  /** Arrivals the whole plan has (`iterations.scheduled` is less when the run was stopped). */
  readonly planned: number;
  /** Scenario iterations. */
  readonly iterations: IterationStats;
  /** All requests together. */
  readonly http: RequestStats;
  /** Per request `name` (or method and URL without query). */
  readonly requests: Readonly<Record<string, RequestStats>>;
  /** Iteration errors by message, most frequent first. */
  readonly errors: readonly { readonly message: string; readonly count: number }[];
  /** Saturation and trustworthiness warnings, in the order raised. */
  readonly warnings: readonly SaturationWarning[];
  /** Per-worker health over the run. */
  readonly health: readonly WorkerHealth[];
}

/**
 * A copy of `@prismtest/core`'s `COOKIE_PAIR_CAP_WARNING_CODE` (the maxCookiePairs tests in
 * run.test.ts listen for core's). Not imported: the coordinator never loads core otherwise, and
 * importing it costs ~40 ms CPU and ~7 MB of heap at every start.
 */
const COOKIE_PAIR_CAP_WARNING_CODE = 'PRISM_COOKIE_PAIR_CAP';

/**
 * The text of the `PRISM_COOKIE_PAIR_CAP` warning of a load test (P0-35): what happened, what it
 * means for reports and the setting to change.
 */
export function cookiePairCapWarning(limit: number, workers: number): string {
  const n = limit.toLocaleString('en-US');
  return `This load test reached maxCookiePairs (${n}): each of its ${workers} worker thread(s) keeps at most ${n} cookie name=value pairs for masking. Cookies registered after that are masked in reports only where they are structured data (cookie objects, Cookie and Set-Cookie headers), not where their name=value appears in other text (for example an expect() failure message the run lists among its errors). If such messages can show cookies, raise maxCookiePairs in loadTest() (or the runLoadTest option), which costs memory.`;
}

function moduleHref(module: string | URL): string {
  if (module instanceof URL) return module.href;
  if (/^file:/i.test(module)) return module;
  return pathToFileURL(resolvePath(module)).href;
}

const isTs = (href: string): boolean => /\.[mc]?ts$/i.test(new URL(href).pathname);

/**
 * `hostArgv` without the flags in `rejected` (as Node.js names them in
 * `ERR_WORKER_INVALID_EXEC_ARGV`), together with the separate value of a rejected flag
 * (`--title x`): in `execArgv`, a token that does not start with `-` is the value of the flag
 * before it.
 */
export function withoutFlags(hostArgv: readonly string[], rejected: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < hostArgv.length; i++) {
    const a = hostArgv[i] ?? '';
    if (!rejected.has(a)) {
      out.push(a);
      continue;
    }
    const value = hostArgv[i + 1];
    if (!a.includes('=') && value !== undefined && !value.startsWith('-')) i++;
  }
  return out;
}

/**
 * Node flags for the workers: inherited unless something must be added. On Node versions that do
 * not strip TypeScript types by default (22.12 to 22.17), `--experimental-strip-types` is added
 * when TypeScript must load, unless the host already decided about type stripping. When the
 * flags are passed explicitly, host flags in `rejected` (ones Node.js does not accept in a worker,
 * see {@link rejectedFlags}) are left out; Node.js leaves them out itself when it inherits.
 */
export function workerExecArgv(
  needsTypeScript: boolean,
  extra: readonly string[],
  hostArgv: readonly string[] = process.execArgv,
  stripsTypes = Boolean((process.features as { typescript?: unknown }).typescript),
  rejected: ReadonlySet<string> = new Set(),
): string[] | undefined {
  const decided = [...hostArgv, ...extra].some((a) =>
    /^--(no-)?experimental-(strip|transform)-types$/.test(a.split('=')[0] ?? ''),
  );
  const addStrip = needsTypeScript && !stripsTypes && !decided;
  if (!addStrip && extra.length === 0) return undefined;
  return [
    ...withoutFlags(hostArgv, rejected),
    ...extra,
    ...(addStrip ? ['--experimental-strip-types'] : []),
  ];
}

/**
 * The flags a `new Worker()` error says Node.js rejected (`ERR_WORKER_INVALID_EXEC_ARGV`, for
 * example V8 or per-process flags such as `--max-old-space-size=2048`), or `undefined` for any
 * other error.
 */
export function rejectedFlags(err: unknown): string[] | undefined {
  if ((err as { code?: unknown } | null)?.code !== 'ERR_WORKER_INVALID_EXEC_ARGV') return undefined;
  const message = (err as { message?: unknown }).message;
  const list = typeof message === 'string' ? /:\s*(\S.*)$/s.exec(message)?.[1] : undefined;
  return list
    ?.split(/,\s*/)
    .map((f) => f.trim())
    .filter((f) => f.startsWith('-'));
}

/**
 * Runs a load test module (PERF-1, PERF-3, PERF-5): imports it, splits its model across
 * `worker_threads`, runs every virtual user on `@prismtest/api`, and resolves with merged metrics
 * and saturation warnings. Rejects if the module is not a load test or a worker fails.
 *
 * Saturation warnings do not fail the run; thresholds with exit codes come with PERF-4.
 *
 * The coordinator reads the model from its own import of the module, which the ESM cache keeps
 * for the life of the process: a module whose model depends on the environment is read once per
 * process (add a query such as `?run=2` to the URL to import it afresh). Workers always import
 * it afresh, but run the coordinator's model.
 *
 * @example
 * ```ts
 * import { runLoadTest } from '@prismtest/perf';
 *
 * const result = await runLoadTest(new URL('./checkout.load.ts', import.meta.url));
 * console.log(result.http.throughput, result.iterations.corrected.p95Ms, result.warnings);
 * ```
 */
export async function runLoadTest(
  module: string | URL,
  options: RunLoadTestOptions = {},
): Promise<LoadResult> {
  const href = moduleHref(module);
  const exportName = options.exportName ?? 'default';
  const mod = (await import(href)) as Record<string, unknown>;
  const def = mod[exportName];
  if (!isLoadTest(def)) {
    throw new TypeError(
      `Export "${exportName}" of ${href} is not a load test: export the value returned by loadTest().`,
    );
  }
  const test = def as LoadTest;
  const model = resolveModel(test.options.model);
  const wanted = options.workers ?? test.options.workers ?? autoWorkers(model);
  if (!Number.isSafeInteger(wanted) || wanted < 1) {
    throw new RangeError(`workers must be an integer >= 1, but got ${String(wanted)}.`);
  }
  const maxCookiePairs = checkMaxCookiePairs(
    options.maxCookiePairs ?? test.options.maxCookiePairs ?? DEFAULT_MAX_COOKIE_PAIRS,
  );
  const shares = splitModel(model, wanted);
  const intervalMs = options.intervalMs ?? 1000;
  const name = test.options.name ?? basename(fileURLToPath(href)).replace(/\.[^.]+$/, '');

  const here = import.meta.url;
  const entry = new URL(here.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', here);
  const needsTypeScript = isTs(entry.href) || isTs(href);
  const hostArgv = process.execArgv;
  const extraArgv = options.execArgv ?? [];
  const rejected = new Set<string>();
  /** A worker; host flags Node.js rejects in workers are dropped and the worker made again. */
  const newWorker = (workerData: WorkerInit): Worker => {
    for (;;) {
      const execArgv = workerExecArgv(needsTypeScript, extraArgv, hostArgv, undefined, rejected);
      try {
        return new Worker(entry, { workerData, ...(execArgv ? { execArgv } : {}) });
      } catch (err) {
        const flags = rejectedFlags(err)?.filter((f) => hostArgv.includes(f) && !rejected.has(f));
        if (flags === undefined || flags.length === 0) throw err;
        for (const f of flags) rejected.add(f);
      }
    }
  };
  const planned = shares.reduce((n, s) => n + s.arrivals, 0);

  const metrics = new RunMetrics();
  const monitor = new SaturationMonitor(shares.length, options.saturation, options.onWarning);

  return new Promise<LoadResult>((resolve, reject) => {
    const workers: Worker[] = [];
    const ready = new Set<number>();
    const done = new Set<number>();
    let startedAt = 0;
    let started = false;
    let settled = false;
    let stopped = false;
    let cpuTimer: ReturnType<typeof setInterval> | undefined;
    let cookieCapWarned = false;

    /** Stops timers and listeners; resolves once every worker has terminated. */
    const cleanup = async (): Promise<void> => {
      clearInterval(cpuTimer);
      options.signal?.removeEventListener('abort', onAbort);
      await Promise.allSettled(workers.map((w) => w.terminate()));
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      void cleanup().then(() => reject(err));
    };
    const send = (m: HostMessage): void => {
      for (const [i, w] of workers.entries()) if (!done.has(i)) w.postMessage(m);
    };
    function onAbort(): void {
      stopped = true;
      if (started) send({ type: 'stop' });
      else finish(); // before start nothing ran: end without waiting for slow workers
    }

    const start = (): void => {
      started = true;
      startedAt = performance.now();
      send({ type: 'start' });
      // Process CPU covers the whole host process: the workers, the coordinator and anything else
      // running in it (a test runner, or a target server started in-process), measured against
      // `workers` cores.
      let cpuMark = process.cpuUsage();
      let tMark = startedAt;
      cpuTimer = setInterval(() => {
        const now = performance.now();
        const cpu = process.cpuUsage(cpuMark);
        cpuMark = process.cpuUsage();
        const busyMs = (cpu.user + cpu.system) / 1000;
        monitor.observeProcess(
          now - startedAt,
          busyMs / ((now - tMark) * shares.length),
          shares.length,
        );
        tMark = now;
      }, intervalMs);
    };

    function finish(): void {
      if (settled) return;
      settled = true;
      const elapsedMs = started ? performance.now() - startedAt : 0;
      // Every worker ran the whole plan unless the run was stopped; then each reported what was
      // due by its stop (nothing if the run never started).
      const iterations = metrics.iterations(elapsedMs, stopped ? undefined : planned);
      monitor.finish(elapsedMs, iterations, iterations.scheduleLag.p99Ms);
      const result: LoadResult = {
        name,
        model,
        workers: shares.length,
        elapsedMs,
        stopped,
        planned,
        iterations,
        http: metrics.http(elapsedMs),
        requests: metrics.byRequest(elapsedMs),
        errors: metrics.errorList(),
        warnings: [...monitor.warnings],
        health: monitor.health(),
      };
      void cleanup().then(() => resolve(result));
    }

    if (options.signal?.aborted) {
      stopped = true;
      finish();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    for (const share of shares) {
      const workerData: WorkerInit = {
        moduleUrl: href,
        exportName,
        model,
        share,
        intervalMs,
        maxCookiePairs,
      };
      let w: Worker;
      try {
        w = newWorker(workerData);
      } catch (err) {
        fail(
          new Error(`Load worker ${share.index} could not start: ${(err as Error).message}`, {
            cause: err,
          }),
        );
        return;
      }
      workers.push(w);
      const i = share.index;
      w.on('message', (m: WorkerMessage) => {
        switch (m.type) {
          case 'ready':
            ready.add(i);
            if (ready.size === shares.length) start();
            break;
          case 'interval':
          case 'done':
            // Once per run, however many threads reach their cap.
            if (m.cookieCap !== undefined && !cookieCapWarned) {
              cookieCapWarned = true;
              process.emitWarning(cookiePairCapWarning(m.cookieCap, shares.length), {
                code: COOKIE_PAIR_CAP_WARNING_CODE,
              });
            }
            metrics.add(m.delta);
            monitor.observeWorker(i, {
              atMs: m.atMs,
              ...m.health,
              queued: m.delta.queued,
            });
            if (m.type === 'done') {
              done.add(i);
              if (done.size === shares.length) finish();
            }
            break;
          case 'error':
            fail(new Error(`Load worker ${i} failed: ${m.message}`));
            break;
        }
      });
      w.on('error', (err) =>
        fail(new Error(`Load worker ${i} crashed: ${err.message}`, { cause: err })),
      );
      w.on('exit', (code) => {
        if (!done.has(i))
          fail(new Error(`Load worker ${i} exited (code ${code}) before it finished.`));
      });
    }
  });
}
