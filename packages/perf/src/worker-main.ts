/**
 * Body of a load-engine worker thread: imports the load test module, builds this worker's HTTP
 * client on `@prismtest/api`, runs its share of the model and posts a metrics delta and health
 * sample every interval.
 */
import http from 'node:http';
import https from 'node:https';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';

import { createHttpClient, type MetricsHook } from '@prismtest/api';

import { ArrivalExecutor } from './arrival.js';
import { isLoadTest } from './define.js';
import type { HostMessage, IntervalHealth, WorkerInit, WorkerMessage } from './messages.js';
import { errorMessage, ThreadMetrics } from './metrics.js';

/** Resolution of the event-loop delay monitor; subtracted from its percentiles. */
const ELD_RESOLUTION_MS = 10;
/** Idle keep-alive socket lifetime, as in `@prismtest/api`'s own pools. */
const FREE_SOCKET_TIMEOUT = 4_000;

function requirePort(): MessagePort {
  if (parentPort === null) throw new Error('worker-main must run in a worker thread.');
  return parentPort;
}
const port = requirePort();
const post = (m: WorkerMessage): void => port.postMessage(m);
const init = workerData as WorkerInit;

// Enabled now and reset at start: the first sample after enable() is measured from an older
// timestamp and would show a bogus delay.
const eld = monitorEventLoopDelay({ resolution: ELD_RESOLUTION_MS });
eld.enable();

const busy = (a: http.Agent): boolean =>
  Object.keys(a.sockets).length > 0 || Object.keys(a.requests).length > 0;

/** Waits (one event-loop turn at a time) until no request uses these agents, or `maxMs`. */
async function socketsClosed(
  agents: { http: http.Agent; https: https.Agent },
  maxMs: number,
): Promise<void> {
  const until = performance.now() + maxMs;
  while ((busy(agents.http) || busy(agents.https)) && performance.now() < until) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  // The transport reports a destroyed request after its socket's 'close': one more turn.
  await new Promise((resolve) => setImmediate(resolve));
}

async function main(): Promise<void> {
  const mod = (await import(init.moduleUrl)) as Record<string, unknown>;
  const def = mod[init.exportName];
  if (!isLoadTest(def)) {
    throw new TypeError(`Export "${init.exportName}" of ${init.moduleUrl} is not a loadTest().`);
  }
  const { options } = def;
  const metrics = new ThreadMetrics();
  const httpOptions = options.http ?? {};
  // Pools sized for this worker's users: without a high maxFreeSockets, keep-alive sockets beyond
  // 256 are closed and reopened between iterations.
  const poolOptions = {
    keepAlive: true,
    scheduling: 'lifo' as const,
    maxFreeSockets: Math.max(256, init.share.vus),
    timeout: FREE_SOCKET_TIMEOUT,
  };
  const ownAgents =
    httpOptions.agents === undefined
      ? { http: new http.Agent(poolOptions), https: new https.Agent(poolOptions) }
      : undefined;
  const userHooks: readonly MetricsHook[] =
    httpOptions.onMetrics === undefined
      ? []
      : Array.isArray(httpOptions.onMetrics)
        ? (httpOptions.onMetrics as readonly MetricsHook[])
        : [httpOptions.onMetrics as MetricsHook];
  const root = createHttpClient({
    ...httpOptions,
    responseBody: httpOptions.responseBody ?? 'discard',
    agents: httpOptions.agents ?? ownAgents,
    onMetrics: [...userHooks, metrics.onRequest],
  });

  let cutOff = false;
  const executor = new ArrivalExecutor({
    share: init.share,
    durationMs: init.model.durationMs,
    gracefulStopMs: init.model.gracefulStopMs,
    scenario: options.scenario,
    data: options.data,
    // Each virtual user has its own cookie jar, so sessions never leak between users.
    newClient: () => root.extend({ cookies: true }),
    metrics,
    // Interrupted iterations' requests are not aborted one by one (a signal on every request cost
    // CPU on every request); closing the pools ends them and releases their sockets.
    onInterrupt: () => {
      cutOff = true;
      ownAgents?.http.destroy();
      ownAgents?.https.destroy();
    },
  });

  let t0 = 0;
  let eluMark = performance.eventLoopUtilization();
  const sample = (type: 'interval' | 'done'): void => {
    const elu = performance.eventLoopUtilization(eluMark).utilization;
    eluMark = performance.eventLoopUtilization();
    const eventLoopDelayP99Ms =
      eld.count > 0 ? Math.max(0, eld.percentile(99) / 1e6 - ELD_RESOLUTION_MS) : 0;
    eld.reset();
    const lag = metrics.scheduleLag;
    const health: IntervalHealth = {
      elu,
      eventLoopDelayP99Ms,
      scheduleLagP99Ms: lag.total > 0 ? lag.percentile(99) / 1000 : Number.NaN,
    };
    post({ type, atMs: performance.now() - t0, delta: metrics.flush(), health });
  };

  const started = new Promise<void>((resolve) => {
    port.on('message', (m: HostMessage) => {
      if (m.type === 'start') resolve();
      else if (m.type === 'stop') executor.stop();
    });
  });
  post({ type: 'ready' });
  await started;

  t0 = performance.now();
  eld.reset();
  eluMark = performance.eventLoopUtilization();
  const timer = setInterval(() => sample('interval'), init.intervalMs);
  try {
    await executor.run();
    // Requests cut off at an interrupt report their error once their sockets have closed: let
    // them land in the final delta (bounded, in case a user-supplied agent keeps them open).
    if (cutOff && ownAgents !== undefined) await socketsClosed(ownAgents, 1_000);
  } finally {
    clearInterval(timer);
  }
  sample('done');
  eld.disable();
  await root.close();
  ownAgents?.http.destroy();
  ownAgents?.https.destroy();
  port.removeAllListeners('message');
}

main().catch((err: unknown) => {
  post({ type: 'error', message: errorMessage(err) });
  port.removeAllListeners('message');
});
