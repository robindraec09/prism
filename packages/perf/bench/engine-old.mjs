/* global URL, console, process */
// Load-engine benchmark: runs the real engine (runLoadTest on @prismtest/api, worker threads)
// against the P0-12 target server in its own process, and prints one row per run.
//
//   pnpm --filter @prismtest/perf build
//   node packages/perf/bench/engine.mjs [--impl raw|http] [--duration-ms 10000] [--runs 5000x1,5000x2,10000x1]
//
// A run is `<rate>x<workers>`; VUs (max in flight) = 2,000 per run. Generator and target share
// the machine, so on small hosts pin them with `taskset` (see benchmarks/load-engine/README.md).
import { fork } from 'node:child_process';
import { availableParallelism, cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { runLoadTest } from '../dist-old/index.js';

const { values: a } = parseArgs({
  options: {
    impl: { type: 'string', default: 'raw' },
    port: { type: 'string', default: '18080' },
    'duration-ms': { type: 'string', default: '10000' },
    vus: { type: 'string', default: '2000' },
    runs: { type: 'string', default: '5000x1,5000x2,10000x1,20000x2' },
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
// The target is killed however the runs end (a failed run would otherwise leave it running).
try {
  await new Promise((resolve, reject) => {
    server.once('message', resolve);
    server.once('exit', (code) => reject(new Error(`target exited (${code})`)));
  });

  console.log(
    `node ${process.version}, ${availableParallelism()} CPUs (${cpus()[0]?.model ?? '?'}), target ${a.impl}`,
  );
  console.log(
    'rate x workers | iter/s | dropped | gen CPU µs/iter | service p50/p95/p99 ms | corrected p50/p95/p99 ms | lag p99 ms | max ELU | warnings',
  );
  let n = 0;
  for (const run of a.runs.split(',')) {
    // A fresh module per run: the coordinator's import is cached, and the model is read from env.
    const scenario = new URL(`./scenario-old.mjs?run=${++n}`, import.meta.url);
    const [rate, workers] = run.split('x').map(Number);
    process.env.BENCH_URL = `http://127.0.0.1:${a.port}`;
    process.env.BENCH_RATE = String(rate);
    process.env.BENCH_VUS = a.vus;
    process.env.BENCH_DURATION_MS = a['duration-ms'];
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const r = await runLoadTest(scenario, { workers });
    const cpu = process.cpuUsage(cpu0);
    const wall = performance.now() - t0;
    const it = r.iterations;
    const s = r.http.latency;
    const c = it.corrected;
    const usPerIter = (cpu.user + cpu.system) / Math.max(1, it.completed + it.failed);
    console.log(
      [
        `${rate} x ${workers}`,
        Math.round(it.throughput),
        it.dropped,
        `${usPerIter.toFixed(1)} (${Math.round(((cpu.user + cpu.system) / 1000 / wall) * 100)} % of a core, incl. start-up)`,
        `${s.p50Ms} / ${s.p95Ms} / ${s.p99Ms}`,
        `${c.p50Ms} / ${c.p95Ms} / ${c.p99Ms}`,
        it.scheduleLag.p99Ms,
        Math.max(...r.health.map((h) => h.maxElu)),
        r.warnings
          .map((w) => `${w.kind}${w.worker === undefined ? '' : `#${w.worker}`}`)
          .join(' ') || '-',
      ].join(' | '),
    );
  }
} finally {
  server.kill();
}
