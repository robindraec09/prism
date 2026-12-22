/**
 * Reference load benchmark for the PERF-5 sign-off (P0-22). Runs, `--repeats` times, interleaved:
 *
 * 1. the idle floor: P0-12 harness, bare node:http, 1 VU, closed, no think time;
 * 2. the bare client at the PRD rate: harness, open model, 5,000/s, 1 worker;
 * 3. the engine (`packages/perf/bench/engine.mjs`, needs `pnpm --filter @prismtest/perf... build`)
 *    at 5,000/s on 1 and 2 workers and at 5,000/s per generator core;
 * 4. 5,000 virtual users: harness, closed model, 1 s think time, 1 worker.
 *
 * and writes `results.json` (raw) and `summary.md` (medians, ranges, PERF-5 checks) to `--out`.
 *
 *   # target on another host (the sign-off setup): start it there first
 *   node benchmarks/load-engine/server.ts --host 0.0.0.0 --port 18080 --impl raw
 *   node benchmarks/load-engine/reference.ts --target-url http://<target-ip>:18080 --out <dir>
 *
 *   # target on this host, pinned to its own CPUs (does not meet the "separate host" rule)
 *   node benchmarks/load-engine/reference.ts --out <dir> [--gen-cpus 0-6 --target-cpus 7]
 *
 * Linux pins with `taskset` (default split: `defaultCpuPlan`). Node 22.12–22.17: add
 * `--experimental-strip-types`.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  defaultCpuPlan,
  engineRuns,
  FLOOR_STEP,
  fromEngine,
  fromHarness,
  HARNESS_CLOSED_STEP,
  HARNESS_OPEN_STEP,
  parseCpuList,
  parseHarnessOutput,
  renderSummary,
  type EngineRow,
  type StepResult,
} from './reference-lib.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const engineBench = fileURLToPath(new URL('../../packages/perf/bench/engine.mjs', import.meta.url));

const { values: a } = parseArgs({
  options: {
    'target-url': { type: 'string' },
    'target-impl': { type: 'string', default: 'raw' },
    port: { type: 'string', default: '18080' },
    'gen-cpus': { type: 'string' },
    'target-cpus': { type: 'string' },
    repeats: { type: 'string', default: '3' },
    'duration-ms': { type: 'string', default: '10000' },
    vus: { type: 'string', default: '2000' },
    'engine-runs': { type: 'string' },
    out: { type: 'string', default: join(here, 'results', `reference-${Date.now()}`) },
    note: { type: 'string', default: '' },
  },
});

const remote = a['target-url'] !== undefined;
const cpuCount = os.availableParallelism();
const plan = defaultCpuPlan(cpuCount, remote);
const linux = process.platform === 'linux';
const genCpus = linux ? (a['gen-cpus'] ?? plan.gen) : '';
const targetCpus = linux && !remote ? (a['target-cpus'] ?? plan.target) : '';
const genCores = genCpus ? parseCpuList(genCpus).length : cpuCount;
const runs = a['engine-runs'] ?? engineRuns(genCores);
const repeats = Number(a.repeats);
const durationMs = Number(a['duration-ms']);
const strip = process.features.typescript ? [] : ['--experimental-strip-types'];
const targetUrl = (a['target-url'] ?? `http://127.0.0.1:${a.port}`).replace(/\/+$/, '');
const outDir = a.out;
mkdirSync(outDir, { recursive: true });

function pinned(cpus: string, argv: string[]): [string, string[]] {
  const full = cpus ? ['taskset', '-c', cpus, ...argv] : argv;
  return [full[0] ?? process.execPath, full.slice(1)];
}

function tryRun(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

// ---- target -------------------------------------------------------------------------------

let target: ChildProcess | undefined;
async function startLocalTarget(): Promise<void> {
  const [cmd, args] = pinned(targetCpus, [
    process.execPath,
    ...strip,
    join(here, 'server.ts'),
    '--port',
    a.port,
    '--impl',
    a['target-impl'],
  ]);
  const proc = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  target = proc;
  await new Promise<void>((resolve, reject) => {
    proc.once('message', () => resolve());
    proc.once('exit', (c) => reject(new Error(`target exited (${c})`)));
  });
}

/** Target CPU time in µs (same-host target only; NaN when it does not answer within 2 s). */
function targetCpuUs(): Promise<number> {
  const proc = target;
  if (!proc) return Promise.resolve(Number.NaN);
  return new Promise((resolve) => {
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
  });
}

/** Waits until the target answers a GET, so a missing remote target fails fast and clearly. */
async function waitForTarget(timeoutMs: number): Promise<void> {
  const until = performance.now() + timeoutMs;
  let last = '';
  while (performance.now() < until) {
    try {
      const res = await fetch(`${targetUrl}/`, { signal: AbortSignal.timeout(2000) });
      await res.arrayBuffer();
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = (e as Error).cause ? String((e as Error).cause) : String(e);
    }
    await sleep(1000);
  }
  throw new Error(`target ${targetUrl} not reachable after ${timeoutMs} ms (${last})`);
}

/** Median round trip of a few sequential GETs from this host, for the host notes. */
async function pingTarget(): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < 21; i++) {
    const t0 = performance.now();
    const res = await fetch(`${targetUrl}/`);
    await res.arrayBuffer();
    times.push(performance.now() - t0);
  }
  times.sort((x, y) => x - y);
  return Math.round((times[10] ?? Number.NaN) * 1000) / 1000;
}

// ---- steps --------------------------------------------------------------------------------

async function measured<T>(
  run: () => Promise<T>,
): Promise<{ value: T; targetCpuPct: number | null; loadAvg: number }> {
  const c0 = await targetCpuUs();
  const t0 = performance.now();
  const value = await run();
  const wall = performance.now() - t0;
  const c1 = await targetCpuUs();
  const pct = ((c1 - c0) / 1000 / wall) * 100;
  return {
    value,
    // Over the whole step, start-up included, so slightly lower than during the measurement.
    targetCpuPct: Number.isFinite(pct) ? Math.round(pct * 10) / 10 : null,
    loadAvg: Math.round((os.loadavg()[0] ?? 0) * 100) / 100,
  };
}

function runChild(argv: string[]): Promise<string> {
  const [cmd, args] = pinned(genCpus, argv);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
      process.stdout.write(d);
    });
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`${argv.join(' ')} exited ${code}`)),
    );
  });
}

async function harness(step: string, repeat: number, args: string[]): Promise<StepResult> {
  console.log(`\n# ${step} (repeat ${repeat})`);
  const m = await measured(() =>
    runChild([
      process.execPath,
      ...strip,
      join(here, 'bench.ts'),
      '--url',
      `${targetUrl}/`,
      '--client',
      'http',
      '--label',
      step,
      ...args,
    ]),
  );
  return fromHarness(parseHarnessOutput(m.value), {
    step,
    repeat,
    targetCpuPct: m.targetCpuPct,
    loadAvg: m.loadAvg,
  });
}

async function engine(repeat: number): Promise<StepResult[]> {
  console.log(`\n# engine ${runs}, ${a.vus} VUs (repeat ${repeat})`);
  const file = join(outDir, `engine-${repeat}.jsonl`);
  rmSync(file, { force: true });
  const m = await measured(() =>
    runChild([
      process.execPath,
      engineBench,
      '--target-url',
      targetUrl,
      '--runs',
      runs,
      '--vus',
      a.vus,
      '--duration-ms',
      String(durationMs),
      '--json',
      file,
    ]),
  );
  const rows = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as EngineRow);
  // Target CPU and load average are per engine invocation (all its runs together).
  return rows.map((row) =>
    fromEngine(row, { repeat, targetCpuPct: m.targetCpuPct, loadAvg: m.loadAvg }),
  );
}

// ---- main ---------------------------------------------------------------------------------

try {
  if (!remote) await startLocalTarget();
  await waitForTarget(remote ? 120_000 : 10_000);

  const cpuModel = os.cpus()[0]?.model ?? '?';
  const lscpu = tryRun('lscpu', []);
  const lscpuField = (field: string): string =>
    new RegExp(`^${field}:\\s*(.+)$`, 'm').exec(lscpu)?.[1]?.trim() ?? '?';
  const host: Record<string, string | number> = {
    date: new Date().toISOString(),
    note: a.note || '—',
    'target placement': remote
      ? `separate host (${targetUrl})`
      : `same host, pinned (does NOT meet the "separate host" rule)`,
    'generator CPUs': genCpus ? `${genCpus} (${genCores} of ${cpuCount})` : `all ${cpuCount}`,
    'target CPUs': remote ? 'remote' : targetCpus || 'not pinned',
    'CPU model': cpuModel,
    'logical CPUs': cpuCount,
    'threads per core / cores per socket / sockets': [
      lscpuField('Thread\\(s\\) per core'),
      lscpuField('Core\\(s\\) per socket'),
      lscpuField('Socket\\(s\\)'),
    ].join(' / '),
    'memory GiB': Math.round(os.totalmem() / 2 ** 30),
    kernel: `${os.type()} ${os.release()}`,
    node: process.version,
    'ulimit -n': tryRun('sh', ['-c', 'ulimit -n']) || '?',
    'load average at start': os
      .loadavg()
      .map((x) => x.toFixed(2))
      .join(' '),
    'median idle round trip ms (fetch, 21 GETs)': await pingTarget(),
    commit: process.env.GITHUB_SHA ?? (tryRun('git', ['rev-parse', 'HEAD']) || '?'),
    runner: process.env.RUNNER_NAME ?? os.hostname(),
    'repeats x duration': `${repeats} x ${durationMs} ms`,
    'engine runs': `${runs}, ${a.vus} VUs`,
  };
  writeFileSync(join(outDir, 'host.txt'), `${JSON.stringify(host, null, 2)}\n\n${lscpu}\n`);

  const results: StepResult[] = [];
  const save = (): void =>
    writeFileSync(join(outDir, 'results.json'), JSON.stringify({ host, results }, null, 2));
  const d = String(durationMs);
  for (let r = 1; r <= repeats; r++) {
    results.push(
      await harness(FLOOR_STEP, r, [
        '--threads',
        '0',
        '--model',
        'closed',
        '--vus',
        '1',
        '--warmup-ms',
        '1000',
        '--duration-ms',
        String(Math.min(durationMs, 5000)),
      ]),
    );
    save();
    results.push(
      await harness(HARNESS_OPEN_STEP, r, [
        '--threads',
        '1',
        '--model',
        'open',
        '--rate',
        '5000',
        '--vus',
        a.vus,
        '--duration-ms',
        d,
      ]),
    );
    save();
    results.push(...(await engine(r)));
    save();
    results.push(
      await harness(HARNESS_CLOSED_STEP, r, [
        '--threads',
        '1',
        '--model',
        'closed',
        '--vus',
        '5000',
        '--think-ms',
        '1000',
        '--duration-ms',
        d,
      ]),
    );
    save();
  }

  const summary = renderSummary(host, results);
  writeFileSync(join(outDir, 'summary.md'), summary);
  console.log(`\n${summary}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
} finally {
  target?.kill();
}
