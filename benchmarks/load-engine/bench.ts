/**
 * One load-generator run. Prints a human summary and a final `RESULT {json}` line.
 *
 *   node bench.ts --url http://127.0.0.1:8080/ --client http|fetch|raw --threads 0|N
 *                 --model closed --vus 64 [--think-ms 0]
 *                 --model open --rate 5000 --vus 1000
 *                 [--warmup-ms 2000] [--duration-ms 10000]
 *
 * threads=0 runs the load in the main thread; threads=N splits VUs/rate evenly across N
 * worker_threads and merges their histograms.
 */
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';
import type { ClientKind } from './clients.ts';
import { Histogram, summarize, type LatencySummary } from '../../packages/perf/src/histogram.ts';
import { runLoad, type LoadHooks, type LoadOptions, type ThreadResult } from './load.ts';

type WorkerMessage =
  | { type: 'measure-start' }
  | { type: 'measure-end' }
  | { type: 'result'; result: ThreadResult };

const { values: a } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:8080/' },
    client: { type: 'string', default: 'http' },
    threads: { type: 'string', default: '0' },
    model: { type: 'string', default: 'closed' },
    vus: { type: 'string', default: '64' },
    'think-ms': { type: 'string', default: '0' },
    rate: { type: 'string', default: '1000' },
    'warmup-ms': { type: 'string', default: '2000' },
    'duration-ms': { type: 'string', default: '10000' },
    sched: { type: 'string', default: 'timer' },
    label: { type: 'string', default: '' },
  },
});

const threads = Number(a.threads);
const base: LoadOptions = {
  client: a.client as ClientKind,
  url: a.url,
  model: a.model === 'open' ? 'open' : 'closed',
  vus: Number(a.vus),
  thinkMs: Number(a['think-ms']),
  rate: Number(a.rate),
  sched: a.sched === 'hybrid' ? 'hybrid' : 'timer',
  warmupMs: Number(a['warmup-ms']),
  durationMs: Number(a['duration-ms']),
};

function share(total: number, n: number, i: number): number {
  return Math.floor(total / n) + (i < total % n ? 1 : 0);
}

// CPU and wall time are sampled when the first thread starts measuring and when the last one
// stops, so worker start-up and warm-up are excluded. The MEASURE_* lines let suite.ts sample the
// target's CPU over the same window.
let cpuStart = process.cpuUsage();
let cpuEnd = cpuStart;
let wallStart = performance.now();
let wallEnd = wallStart;
let started = 0;
let ended = 0;
const hooks: LoadHooks = {
  onMeasureStart: () => {
    if (started++ > 0) return;
    cpuStart = process.cpuUsage();
    wallStart = performance.now();
    process.stdout.write('MEASURE_START\n');
  },
  onMeasureEnd: () => {
    if (++ended < Math.max(1, threads)) return;
    cpuEnd = process.cpuUsage();
    wallEnd = performance.now();
    process.stdout.write('MEASURE_END\n');
  },
};

let results: ThreadResult[];
if (threads <= 0) {
  results = [await runLoad(base, hooks)];
} else {
  results = await Promise.all(
    Array.from({ length: threads }, (_, i) => {
      const opts: LoadOptions = {
        ...base,
        vus: share(base.vus, threads, i),
        rate: base.rate / threads,
      };
      return new Promise<ThreadResult>((resolve, reject) => {
        const w = new Worker(new URL('./worker.ts', import.meta.url), { workerData: opts });
        w.on('message', (m: WorkerMessage) => {
          if (m.type === 'measure-start') hooks.onMeasureStart?.();
          else if (m.type === 'measure-end') hooks.onMeasureEnd?.();
          else resolve(m.result);
        });
        w.once('error', reject);
      });
    }),
  );
}

const latency = new Histogram();
const corrected = new Histogram();
const schedLag = new Histogram();
const perSecond: number[] = [];
let requests = 0;
let arrivals = 0;
let unfinished = 0;
let errors = 0;
let non2xx = 0;
for (const r of results) {
  latency.merge(r.latency);
  corrected.merge(r.corrected);
  schedLag.merge(r.schedLag);
  requests += r.requests;
  arrivals += r.arrivals;
  unfinished += r.unfinished;
  errors += r.errors;
  non2xx += r.non2xx;
  r.perSecond.forEach((c, i) => (perSecond[i] = (perSecond[i] ?? 0) + (c ?? 0)));
}

const cpuUs = cpuEnd.user - cpuStart.user + (cpuEnd.system - cpuStart.system);
const wallMs = wallEnd - wallStart;
const seconds = base.durationMs / 1000;
const fullSeconds = perSecond.slice(0, Math.max(1, Math.floor(seconds))).map((c) => c ?? 0);

interface Result {
  label: string;
  config: LoadOptions & { threads: number };
  rps: number;
  requests: number;
  errors: number;
  non2xx: number;
  rpsPerSecondMin: number;
  rpsPerSecondMax: number;
  latency: LatencySummary;
  corrected: LatencySummary | null;
  schedLag: LatencySummary | null;
  maxQueue: number;
  arrivals: number | null;
  unfinished: number | null;
  cpuPctOfOneCore: number;
  cpuUsPerRequest: number;
  eluMax: number;
  eldP99MsMax: number;
  eldMaxMs: number;
  cores: number;
  node: string;
}

const out: Result = {
  label: a.label,
  config: { ...base, threads },
  rps: Math.round(requests / seconds),
  requests,
  errors,
  non2xx,
  rpsPerSecondMin: Math.min(...fullSeconds),
  rpsPerSecondMax: Math.max(...fullSeconds),
  latency: summarize(latency),
  corrected: base.model === 'open' ? summarize(corrected) : null,
  schedLag: base.model === 'open' ? summarize(schedLag) : null,
  maxQueue: Math.max(...results.map((r) => r.maxQueue)),
  arrivals: base.model === 'open' ? arrivals : null,
  unfinished: base.model === 'open' ? unfinished : null,
  cpuPctOfOneCore: Math.round((cpuUs / 1000 / wallMs) * 1000) / 10,
  cpuUsPerRequest: requests ? Math.round((cpuUs / requests) * 10) / 10 : 0,
  eluMax: Math.round(Math.max(...results.map((r) => r.elu)) * 1000) / 1000,
  eldP99MsMax: Math.round(Math.max(...results.map((r) => r.eldP99Ms)) * 100) / 100,
  eldMaxMs: Math.round(Math.max(...results.map((r) => r.eldMaxMs)) * 100) / 100,
  cores: os.availableParallelism(),
  node: process.version,
};

const l = out.latency;
console.log(
  `${out.label || `${base.client} t=${threads} ${base.model}`}: ${out.rps} req/s, ` +
    `p50 ${l.p50Ms} p95 ${l.p95Ms} p99 ${l.p99Ms} max ${l.maxMs} ms, err ${errors}, ` +
    `cpu ${out.cpuPctOfOneCore}% (${out.cpuUsPerRequest} µs/req), ELU ${out.eluMax}`,
);
console.log(`RESULT ${JSON.stringify(out)}`);
process.exit(0);
