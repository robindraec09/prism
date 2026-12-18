/* global URL, console, process, setTimeout, AbortController */
// Request-path micro-benchmark (P0-29): CPU per request of each layer the load engine adds over a
// bare node:http request, in one thread, against the P0-12 target server in its own process.
//
//   pnpm --filter @prismtest/api --filter @prismtest/perf build
//   node packages/perf/bench/request-path.mjs [--mode closed|rate] [--rows a,b] [--rounds 7]
//                                            [--requests 20000] [--concurrency 8]
//                                            [--rate 5000] [--duration-ms 4000] [--impl raw|http]
//
// closed: `concurrency` loops, each sends the next request when the last one ends; `requests` per
//   row per round. Low noise; isolates per-request cost.
// rate:   arrivals at a fixed `rate` for `duration-ms` with a timer scheduler (as the engine's),
//   so wake-up costs are included. Rows `sched-*` use a minimal scheduler, `exec-*` the engine's
//   ArrivalExecutor and ThreadMetrics.
//
// Rows run in a random order every round; the table shows the median and range of CPU µs per
// request (user + system of this whole process, so V8's GC threads count) and the request rate.
import { fork } from 'node:child_process';
import http from 'node:http';
import { availableParallelism, cpus } from 'node:os';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createHttpClient } from '@prismtest/api';

import { ArrivalExecutor, iterationClient } from '../dist/arrival.js';
import { ThreadMetrics } from '../dist/metrics.js';

// The engine's hold/release bookkeeping for own-signal requests (a count per held scope).
function signals(plain, scope) {
  const held = new Map();
  return {
    plain,
    hold: () => {
      const s = scope();
      held.set(s, (held.get(s) ?? 0) + 1);
      return s;
    },
    release: (s) => {
      const n = held.get(s) ?? 0;
      if (n > 1) held.set(s, n - 1);
      else held.delete(s);
    },
  };
}

const { values: a } = parseArgs({
  options: {
    mode: { type: 'string', default: 'closed' },
    rows: { type: 'string', default: '' },
    rounds: { type: 'string', default: '7' },
    requests: { type: 'string', default: '20000' },
    concurrency: { type: 'string', default: '8' },
    rate: { type: 'string', default: '5000' },
    'duration-ms': { type: 'string', default: '4000' },
    vus: { type: 'string', default: '2000' },
    impl: { type: 'string', default: 'raw' },
    port: { type: 'string', default: '18090' },
  },
});

const serverPath = fileURLToPath(
  new URL('../../../benchmarks/load-engine/server.ts', import.meta.url),
);
const strip = process.features.typescript ? [] : ['--experimental-strip-types'];
const server = fork(serverPath, ['--port', a.port, '--impl', a.impl], {
  execArgv: strip,
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
});
const base = `http://127.0.0.1:${a.port}`;

// Main-thread GC pauses (V8 reports them as `gc` entries): total and longest per row run.
const gc = { total: 0, max: 0 };
new PerformanceObserver((list) => {
  for (const e of list.getEntries()) {
    gc.total += e.duration;
    if (e.duration > gc.max) gc.max = e.duration;
  }
}).observe({ entryTypes: ['gc'] });
const gcReset = () => {
  gc.total = 0;
  gc.max = 0;
};
/** GC entries are delivered asynchronously: let them arrive before reading `gc`. */
const gcSettle = () => new Promise((resolve) => setTimeout(resolve, 20));

const poolOptions = { keepAlive: true, scheduling: 'lifo', maxFreeSockets: 2000, timeout: 4000 };

/** The P0-12 harness's client: plain options object, no headers, body drained. */
function bareSender() {
  const agent = new http.Agent(poolOptions);
  const options = { host: '127.0.0.1', port: Number(a.port), path: '/', method: 'GET', agent };
  return () =>
    new Promise((resolve, reject) => {
      const req = http.request(options, (res) => {
        res.on('error', reject);
        res.on('end', () => resolve(res.statusCode));
        res.resume();
      });
      req.on('error', reject);
      req.end();
    });
}

/** A worker's root client, as worker-main.ts builds it (`hook`: with the metrics hook). */
function rootClient(metrics) {
  return createHttpClient({
    baseURL: base,
    responseBody: 'discard',
    agents: { http: new http.Agent(poolOptions) },
    onMetrics: metrics === undefined ? [] : [metrics.onRequest],
  });
}

// Closed-model rows: each returns `send()` for one request of one of `concurrency` loops.
const closedRows = {
  bare: () => {
    const send = bareSender();
    return () => send;
  },
  // What the api transport hands node:http: a URL object and the default `accept-encoding`.
  'bare+url+header': () => {
    const agent = new http.Agent(poolOptions);
    const headers = { 'accept-encoding': 'gzip, deflate, br' };
    return () => () =>
      new Promise((resolve, reject) => {
        const req = http.request(new URL(`${base}/`), { method: 'GET', headers, agent }, (res) => {
          res.on('error', reject);
          res.on('end', () => resolve(res.statusCode));
          res.resume();
        });
        req.on('error', reject);
        req.end();
      });
  },
  client: () => {
    const api = rootClient(undefined);
    return () => () => api.get('/', { name: 'get' });
  },
  'client+hook': () => {
    const api = rootClient(new ThreadMetrics());
    return () => () => api.get('/', { name: 'get' });
  },
  // Per-user client with its own cookie jar (no cookies ever set), as the engine's users.
  'user+jar': () => {
    const root = rootClient(new ThreadMetrics());
    return () => {
      const api = root.extend({ cookies: true });
      return () => api.get('/', { name: 'get' });
    };
  },
  // Plus a fresh AbortController per request (one iteration per request): the pre-P0-29 engine's
  // per-iteration signal.
  'user+jar+iter-signal': () => {
    const root = rootClient(new ThreadMetrics());
    return () => {
      let signal;
      const api = iterationClient(
        root.extend({ cookies: true }),
        signals(
          () => signal,
          () => new AbortController(),
        ),
      );
      return () => {
        signal = new AbortController().signal;
        return api.get('/', { name: 'get' });
      };
    };
  },
  // The engine's path since P0-29 for a scenario that never reads `signal`: one controller per
  // user, shared by all its requests.
  'user+jar+user-signal': () => {
    const root = rootClient(new ThreadMetrics());
    return () => {
      const user = new AbortController().signal;
      const api = iterationClient(
        root.extend({ cookies: true }),
        signals(
          () => user,
          () => new AbortController(),
        ),
      );
      return () => api.get('/', { name: 'get' });
    };
  },
  // A scenario passing its own signal on every request (an expect() poll: a fresh signal per
  // attempt): combined with the iteration's lazily created signal (P0-29 review B1) and held
  // until it settles (round 2), one iteration per request.
  'user+jar+own-signal': () => {
    const root = rootClient(new ThreadMetrics());
    return () => {
      const user = new AbortController().signal;
      let iteration;
      const api = iterationClient(
        root.extend({ cookies: true }),
        signals(
          () => user,
          () => (iteration ??= new AbortController()),
        ),
      );
      return () => {
        iteration = undefined;
        return api.get('/', { name: 'get', signal: new AbortController().signal });
      };
    };
  },
};

async function runClosed(make, requests, concurrency) {
  const loopFactory = make();
  const loops = Array.from({ length: concurrency }, () => loopFactory());
  let left = requests;
  const loop = async (send) => {
    while (left-- > 0) await send();
  };
  // Warm-up: sockets open, code optimised.
  left = Math.min(2000, requests);
  await Promise.all(loops.map(loop));
  left = requests;
  await gcSettle();
  gcReset();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  await Promise.all(loops.map(loop));
  const cpu = process.cpuUsage(cpu0);
  const wall = performance.now() - t0;
  await gcSettle();
  return {
    us: (cpu.user + cpu.system) / requests,
    rps: (requests * 1000) / wall,
    n: requests,
    gcUs: (gc.total * 1000) / requests,
    gcMax: gc.max,
  };
}

// Rate rows: a scenario run once per arrival.
const rateRows = {
  'sched+bare': { sched: 'mini', scenario: () => bareSender() },
  'exec+bare': { sched: 'exec', scenario: () => bareSender(), client: 'none' },
  'exec+client': { sched: 'exec', client: 'engine' },
  // The scenario passes its own fresh signal on each request (an expect()-style poll).
  'exec+client+own-signal': { sched: 'exec', client: 'engine', ownSignal: true },
};

/** Minimal timer scheduler: wakes at the next due arrival and starts all that are due. */
function miniScheduler(rate, durationMs, run) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const total = Math.ceil((rate * durationMs) / 1000);
    let next = 0;
    let inFlight = 0;
    let done = false;
    const finish = () => {
      if (done && inFlight === 0) resolve(total);
    };
    const tick = () => {
      const now = performance.now();
      while (next < total && t0 + (next * 1000) / rate <= now) {
        next++;
        inFlight++;
        run().then(() => {
          inFlight--;
          finish();
        });
      }
      if (next >= total) {
        done = true;
        finish();
        return;
      }
      setTimeout(tick, Math.max(0, t0 + (next * 1000) / rate - performance.now()));
    };
    tick();
  });
}

async function runRate(row, rate, durationMs, vus) {
  const metrics = new ThreadMetrics();
  let completed;
  await gcSettle();
  gcReset();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  if (row.sched === 'mini') {
    const send = row.scenario();
    completed = await miniScheduler(rate, durationMs, send);
  } else {
    const share = {
      index: 0,
      workers: 1,
      rate,
      arrivals: Math.ceil((rate * durationMs) / 1000),
      vus,
      vuIdOffset: 0,
    };
    let scenario;
    let newClient = () => undefined;
    if (row.client === 'none') {
      const send = row.scenario();
      scenario = () => send();
    } else {
      const root = rootClient(metrics);
      newClient = () => root.extend({ cookies: true });
      scenario = row.ownSignal
        ? async ({ api }) => {
            await api.get('/', { name: 'get', signal: new AbortController().signal });
          }
        : async ({ api }) => {
            await api.get('/', { name: 'get' });
          };
    }
    const ex = new ArrivalExecutor({
      share,
      durationMs,
      gracefulStopMs: 5000,
      scenario,
      newClient,
      metrics,
    });
    await ex.run();
    completed = share.arrivals;
  }
  const cpu = process.cpuUsage(cpu0);
  const wall = performance.now() - t0;
  const lag = metrics.scheduleLag;
  await gcSettle();
  return {
    gcUs: (gc.total * 1000) / completed,
    gcMax: gc.max,
    us: (cpu.user + cpu.system) / completed,
    rps: (completed * 1000) / wall,
    n: completed,
    lagP99: lag.total > 0 ? lag.percentile(99) / 1000 : Number.NaN,
  };
}

const median = (xs) => {
  const s = [...xs].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

try {
  await new Promise((resolve, reject) => {
    server.once('message', resolve);
    server.once('exit', (code) => reject(new Error(`target exited (${code})`)));
  });
  const closed = a.mode !== 'rate';
  const all = closed ? closedRows : rateRows;
  const names = a.rows === '' ? Object.keys(all) : a.rows.split(',');
  const rounds = Number(a.rounds);
  console.log(
    `node ${process.version}, ${availableParallelism()} CPUs (${cpus()[0]?.model ?? '?'}), target ${a.impl}, ` +
      (closed
        ? `closed, ${a.concurrency} in flight, ${a.requests} requests per row`
        : `rate ${a.rate}/s for ${a['duration-ms']} ms, ${a.vus} VUs`) +
      `, ${rounds} rounds`,
  );
  const results = Object.fromEntries(names.map((n) => [n, []]));
  for (let r = 0; r < rounds; r++) {
    const order = [...names].sort(() => Math.random() - 0.5);
    for (const name of order) {
      const row = all[name];
      if (row === undefined) throw new Error(`unknown row ${name}`);
      results[name].push(
        closed
          ? await runClosed(row, Number(a.requests), Number(a.concurrency))
          : await runRate(row, Number(a.rate), Number(a['duration-ms']), Number(a.vus)),
      );
    }
  }
  console.log(
    'row | CPU µs/req median (min–max) | req/s median | GC pause µs/req median | longest GC pause ms' +
      (closed ? '' : ' | lag p99 ms median'),
  );
  for (const name of names) {
    const rs = results[name];
    const us = rs.map((x) => x.us);
    console.log(
      [
        name,
        `${median(us).toFixed(1)} (${Math.min(...us).toFixed(1)}–${Math.max(...us).toFixed(1)})`,
        Math.round(median(rs.map((x) => x.rps))),
        median(rs.map((x) => x.gcUs)).toFixed(2),
        Math.max(...rs.map((x) => x.gcMax)).toFixed(2),
        ...(closed ? [] : [median(rs.map((x) => x.lagP99)).toFixed(2)]),
      ].join(' | '),
    );
  }
} finally {
  server.kill();
}
