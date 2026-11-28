/**
 * Runs the benchmark matrix used for docs/design/load-engine.md and writes the raw results.
 *
 *   node suite.ts [--quick] [--only A,B] [--out results/<name>.json] [--gen-cpus 0] [--srv-cpus 1]
 *
 * Linux: the generator and the target are pinned to disjoint CPU sets with `taskset` so the
 * per-core cost of the generator can be measured without the target stealing its CPU. On an
 * 8-core machine use e.g. --gen-cpus 0-7 --srv-cpus 8-15 --all-cpus 0-15 --max-threads 8
 * (a separate target machine is better still).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const here = dirname(fileURLToPath(import.meta.url));
const { values: a } = parseArgs({
  options: {
    quick: { type: 'boolean', default: false },
    only: { type: 'string', default: '' },
    out: { type: 'string', default: '' },
    'gen-cpus': { type: 'string', default: '0' },
    'srv-cpus': { type: 'string', default: '1' },
    'all-cpus': { type: 'string', default: '0-1' },
    'warmup-ms': { type: 'string', default: '2000' },
    'duration-ms': { type: 'string', default: '8000' },
    'max-threads': { type: 'string', default: '2' },
  },
});
const WARMUP = Number(a.quick ? 1000 : a['warmup-ms']);
const DURATION = Number(a.quick ? 3000 : a['duration-ms']);
const only = new Set(a.only ? a.only.split(',') : []);
const hasTaskset = process.platform === 'linux';

function pinned(cpus: string, cmd: string[]): string[] {
  return hasTaskset && cpus ? ['taskset', '-c', cpus, ...cmd] : cmd;
}

interface Target {
  proc: ChildProcess;
  cpu(): Promise<number>;
  stop(): void;
}

async function startTarget(port: number, impl: string, cpus: string, extra: string[] = []) {
  const argv = pinned(cpus, [
    process.execPath,
    join(here, 'server.ts'),
    '--port',
    String(port),
    '--impl',
    impl,
    ...extra,
  ]);
  const [cmd = process.execPath, ...rest] = argv;
  const proc = spawn(cmd, rest, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  await new Promise<void>((resolve, reject) => {
    proc.once('message', () => resolve());
    proc.once('exit', (c) => reject(new Error(`target exited ${c}`)));
  });
  const t: Target = {
    proc,
    // resolves NaN if the target does not answer within 2 s
    cpu: () =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          proc.off('message', onMessage);
          resolve(Number.NaN);
        }, 2000);
        const onMessage = (m: { type?: string; usage?: NodeJS.CpuUsage }): void => {
          if (m.type !== 'cpu' || !m.usage) return;
          clearTimeout(timer);
          proc.off('message', onMessage);
          resolve(m.usage.user + m.usage.system);
        };
        proc.on('message', onMessage);
        proc.send({ cmd: 'cpu' });
      }),
    stop: () => proc.kill(),
  };
  return t;
}

interface Run {
  group: string;
  label: string;
  target: TargetName;
  genCpus: string;
  args: string[];
}

interface Outcome extends Record<string, unknown> {
  group: string;
  target: string;
  genCpus: string;
  targetCpuPct: number;
}

async function runOne(r: Run, target: Target, port: number): Promise<Outcome> {
  const argv = pinned(r.genCpus, [
    process.execPath,
    join(here, 'bench.ts'),
    '--url',
    `http://127.0.0.1:${port}/`,
    '--warmup-ms',
    String(WARMUP),
    '--duration-ms',
    String(DURATION),
    '--label',
    r.label,
    ...r.args,
  ]);
  const [cmd = process.execPath, ...rest] = argv;
  const child = spawn(cmd, rest, { stdio: ['ignore', 'pipe', 'inherit'] });
  // Sample the target's CPU when the generator reports the start and end of its measurement
  // window (MEASURE_START / MEASURE_END lines on stdout).
  let stdout = '';
  let c0: Promise<number> | null = null;
  let c1: Promise<number> | null = null;
  let t0 = 0;
  let t1 = 0;
  child.stdout.on('data', (d: Buffer) => {
    stdout += d.toString();
    if (!c0 && stdout.includes('MEASURE_START')) {
      t0 = performance.now();
      c0 = target.cpu();
    }
    if (!c1 && stdout.includes('MEASURE_END')) {
      t1 = performance.now();
      c1 = target.cpu();
    }
  });
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const targetCpuUs = (await (c1 ?? Number.NaN)) - (await (c0 ?? Number.NaN));
  const line = stdout.split('\n').find((s) => s.startsWith('RESULT '));
  if (!line) throw new Error(`no result for ${r.label}:\n${stdout}`);
  const res = JSON.parse(line.slice(7)) as Record<string, unknown>;
  const targetCpuPct = Math.round((targetCpuUs / 1000 / (t1 - t0)) * 1000) / 10;
  const summary = stdout.split('\n').find((s) => !s.startsWith('MEASURE_')) ?? '';
  console.log(`${summary} | target cpu ${targetCpuPct}%`);
  return { ...res, group: r.group, target: r.target, genCpus: r.genCpus, targetCpuPct };
}

const G = a['gen-cpus'];
const S = a['srv-cpus'];
const ALL = a['all-cpus'];
const closed = (vus: number, think = 0): string[] => [
  '--model',
  'closed',
  '--vus',
  String(vus),
  '--think-ms',
  String(think),
];
const open = (rate: number, maxVus: number): string[] => [
  '--model',
  'open',
  '--rate',
  String(rate),
  '--vus',
  String(maxVus),
];

const MAX_THREADS = Number(a['max-threads']);
const threadSteps = [1, 2, 4, 8, 16].filter((t) => t < MAX_THREADS).concat(MAX_THREADS);

const runs: Run[] = [
  // A. per-core cost of each client, closed model, 64 connections, no think time
  ...(['http', 'fetch', 'raw'] as const).map(
    (c): Run => ({
      group: 'A',
      label: `A ${c} main-thread 64vu`,
      target: 'raw',
      genCpus: G,
      args: ['--client', c, '--threads', '0', ...closed(64)],
    }),
  ),
  ...(['http', 'fetch'] as const).map(
    (c): Run => ({
      group: 'A',
      label: `A ${c} 1-worker 64vu`,
      target: 'raw',
      genCpus: G,
      args: ['--client', c, '--threads', '1', ...closed(64)],
    }),
  ),
  {
    group: 'A',
    label: 'A http main-thread 64vu vs node:http target',
    target: 'http',
    genCpus: G,
    args: ['--client', 'http', '--threads', '0', ...closed(64)],
  },
  // B. connection / VU scaling, no think time (latency = VUs / throughput by Little's law)
  ...[1, 16, 256, 1000, 5000].map(
    (v): Run => ({
      group: 'B',
      label: `B http 1-worker ${v}vu`,
      target: 'raw',
      genCpus: G,
      args: ['--client', 'http', '--threads', '1', ...closed(v)],
    }),
  ),
  {
    group: 'B',
    label: 'B fetch 1-worker 5000vu',
    target: 'raw',
    genCpus: G,
    args: ['--client', 'fetch', '--threads', '1', ...closed(5000)],
  },
  // C. PRD scenario: 5,000 VUs with 1 s think time ~= 5,000 req/s
  ...(['http', 'fetch', 'raw'] as const).map(
    (c): Run => ({
      group: 'C',
      label: `C ${c} 1-worker 5000vu think1s`,
      target: 'raw',
      genCpus: G,
      args: ['--client', c, '--threads', '1', ...closed(5000, 1000)],
    }),
  ),
  // G. same 5,000 req/s with fewer connections per thread (what 8 workers would each see)
  ...(['http', 'raw'] as const).flatMap((c) =>
    (
      [
        [1250, 250],
        [625, 125],
      ] as const
    ).map(
      ([v, t]): Run => ({
        group: 'G',
        label: `G ${c} 1-worker ${v}vu think${t}ms`,
        target: 'raw',
        genCpus: G,
        args: ['--client', c, '--threads', '1', ...closed(v, t)],
      }),
    ),
  ),
  // D. open model (arrival rate), max 2,000 in flight
  ...[5000, 10000, 20000, 30000].map(
    (r): Run => ({
      group: 'D',
      label: `D http 1-worker open ${r}/s`,
      target: 'raw',
      genCpus: G,
      args: ['--client', 'http', '--threads', '1', ...open(r, 2000)],
    }),
  ),
  ...[5000, 10000].map(
    (r): Run => ({
      group: 'D',
      label: `D http 1-worker open ${r}/s hybrid-sched`,
      target: 'raw',
      genCpus: G,
      args: ['--client', 'http', '--threads', '1', '--sched', 'hybrid', ...open(r, 2000)],
    }),
  ),
  {
    group: 'D',
    label: 'D fetch 1-worker open 5000/s',
    target: 'raw',
    genCpus: G,
    args: ['--client', 'fetch', '--threads', '1', ...open(5000, 2000)],
  },
  // E. coordinated omission: target stalls 200 ms every 2 s
  {
    group: 'E',
    label: 'E http closed 16vu, stalling target',
    target: 'stall',
    genCpus: G,
    args: ['--client', 'http', '--threads', '1', ...closed(16)],
  },
  {
    group: 'E',
    label: 'E http open 2000/s, stalling target',
    target: 'stall',
    genCpus: G,
    args: ['--client', 'http', '--threads', '1', ...open(2000, 2000)],
  },
  // F. worker scaling with generator and target sharing all CPUs (contended)
  ...threadSteps.map(
    (t): Run => ({
      group: 'F',
      label: `F http ${t}-worker 256vu, shared CPUs`,
      target: 'raw-shared',
      genCpus: ALL,
      args: ['--client', 'http', '--threads', String(t), ...closed(256)],
    }),
  ),
  // H. PRD scenarios spread over --max-threads workers on the generator CPUs (for 8-core re-runs)
  ...(MAX_THREADS > 1
    ? [
        {
          group: 'H',
          label: `H http ${MAX_THREADS}-worker 5000vu think1s`,
          target: 'raw' as const,
          genCpus: G,
          args: ['--client', 'http', '--threads', String(MAX_THREADS), ...closed(5000, 1000)],
        },
        {
          group: 'H',
          label: `H http ${MAX_THREADS}-worker open 5000/s`,
          target: 'raw' as const,
          genCpus: G,
          args: ['--client', 'http', '--threads', String(MAX_THREADS), ...open(5000, 2000)],
        },
        {
          group: 'H',
          label: `H http ${MAX_THREADS}-worker max throughput 2000vu`,
          target: 'raw' as const,
          genCpus: G,
          args: ['--client', 'http', '--threads', String(MAX_THREADS), ...closed(2000)],
        },
      ]
    : []),
];

const ports = { raw: 18080, http: 18081, stall: 18082, 'raw-shared': 18083 } as const;
type TargetName = keyof typeof ports;
const targets: Record<TargetName, Target> = {
  raw: await startTarget(ports.raw, 'raw', S),
  http: await startTarget(ports.http, 'http', S),
  stall: await startTarget(ports.stall, 'raw', S, [
    '--stall-every-ms',
    '2000',
    '--stall-ms',
    '200',
  ]),
  'raw-shared': await startTarget(ports['raw-shared'], 'raw', ALL),
};

const cpus = os.cpus();
const system = {
  date: new Date().toISOString(),
  node: process.version,
  platform: `${os.type()} ${os.release()} ${os.arch()}`,
  cpuModel: cpus[0]?.model ?? 'unknown',
  logicalCpus: cpus.length,
  memoryGiB: Math.round(os.totalmem() / 2 ** 30),
  loadavgAtStart: os.loadavg(),
  warmupMs: WARMUP,
  durationMs: DURATION,
  genCpus: G,
  srvCpus: S,
};
console.log(JSON.stringify(system));

const outcomes: Outcome[] = [];
try {
  for (const r of runs) {
    if (only.size && !only.has(r.group)) continue;
    outcomes.push(await runOne(r, targets[r.target], ports[r.target]));
    await sleep(500);
  }
} finally {
  for (const t of Object.values(targets)) t.stop();
}

if (a.out) {
  writeFileSync(join(here, a.out), JSON.stringify({ system, results: outcomes }, null, 2) + '\n');
  console.log(`wrote ${a.out}`);
}
process.exit(0);
