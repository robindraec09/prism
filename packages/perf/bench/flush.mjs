/* global console, process */
// Metrics flush micro-benchmark: time one worker spends in ThreadMetrics.flush() per interval,
// with `keys` request keys that each saw requests in the interval (the worst case is 100 keys,
// MAX_REQUEST_KEYS). The flush runs on the worker's event loop, so this time is added to the
// schedule lag of any arrival due during it.
//
//   pnpm --filter @prismtest/perf build
//   node packages/perf/bench/flush.mjs [--keys 100] [--rate 5000] [--intervals 50]
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

import { ThreadMetrics } from '../dist/metrics.js';

const { values: a } = parseArgs({
  options: {
    keys: { type: 'string', default: '100' },
    rate: { type: 'string', default: '5000' },
    intervals: { type: 'string', default: '50' },
  },
});
const keys = Number(a.keys);
const rate = Number(a.rate);
const intervals = Number(a.intervals);

// Deterministic pseudo-random latencies: log-normal-ish around 1 ms with a long tail.
let seed = 42;
const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
const latencyMs = () => Math.exp(rnd() * 4 - 1) * (rnd() < 0.01 ? 50 : 1);

const m = new ThreadMetrics();
const times = [];
for (let i = 0; i < intervals; i++) {
  // One interval of traffic (1 s at `rate`), spread over the keys.
  for (let r = 0; r < rate; r++) {
    const ms = latencyMs();
    m.onRequest({
      name: `key ${r % keys}`,
      method: 'GET',
      url: '/',
      status: 200,
      timings: { total: ms },
    });
    m.iterationStarted(rnd() * 2000);
    m.iterationEnded(ms * 1000, ms * 1000 + rnd() * 500);
  }
  const t = performance.now();
  m.flush();
  times.push(performance.now() - t);
}
times.sort((x, y) => x - y);
const pick = (p) => times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))];
console.log(
  `node ${process.version}, ${keys} keys, ${rate} req/interval, ${intervals} intervals: ` +
    `flush p50 ${pick(50).toFixed(2)} ms, p95 ${pick(95).toFixed(2)} ms, max ${times.at(-1).toFixed(2)} ms`,
);
