/**
 * Pure helpers for the reference benchmark (`reference.ts`, P0-22): CPU sets, the run plan,
 * normalising harness and engine results, and the Markdown summary with the PERF-5 checks.
 * Kept free of I/O so they can be unit-tested.
 */

/** Parses a `taskset`-style CPU list (`0-2,5`) into sorted, distinct CPU numbers. */
export function parseCpuList(list: string): number[] {
  const out = new Set<number>();
  for (const part of list.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(p);
    if (!m) throw new Error(`bad CPU list: "${list}"`);
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (to < from) throw new Error(`bad CPU range: "${p}"`);
    for (let c = from; c <= to; c++) out.add(c);
  }
  return [...out].sort((x, y) => x - y);
}

/** Formats CPU numbers as a compact `taskset` list (`[0,1,2,5]` → `0-2,5`). */
export function formatCpuList(cpus: readonly number[]): string {
  const sorted = [...new Set(cpus)].sort((x, y) => x - y);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === (sorted[j] ?? 0) + 1) j++;
    parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(',');
}

export interface CpuPlan {
  /** CPUs for the load generator, `''` = not pinned. */
  gen: string;
  /** CPUs for a target on the same host, `''` = not pinned or no local target. */
  target: string;
}

/**
 * Default CPU split. With a target on another host the generator gets every CPU (not pinned).
 * On one host the target (one single-threaded process) gets the last CPU and the generator the
 * rest; from 16 CPUs on, the generator gets CPUs 0–7 (the 8-core reference) and the target the
 * rest. One CPU cannot be split.
 */
export function defaultCpuPlan(cpuCount: number, remoteTarget: boolean): CpuPlan {
  if (remoteTarget || cpuCount < 2) return { gen: '', target: '' };
  if (cpuCount >= 16) return { gen: '0-7', target: `8-${cpuCount - 1}` };
  return {
    gen: formatCpuList(Array.from({ length: cpuCount - 1 }, (_, i) => i)),
    target: `${cpuCount - 1}`,
  };
}

/**
 * Engine runs (`<rate>x<workers>`): the PRD rate on one and two workers, and 5,000/s per
 * generator core on one worker per core (capped at 8, the reference machine), to show headroom.
 */
export function engineRuns(genCores: number): string {
  const w = Math.max(1, Math.min(8, genCores));
  return [...new Set(['5000x1', '5000x2', `${5000 * w}x${w}`])].join(',');
}

/** One measured step of one repeat, from either the P0-12 harness or the engine. */
export interface StepResult {
  step: string;
  repeat: number;
  /** Requests (harness) or iterations (engine) per second. */
  rate: number;
  /** Service time (request latency), ms. */
  p50: number;
  p95: number;
  p99: number;
  /** Intended-start latency (open model only), ms. */
  correctedP95: number | null;
  /** Schedule lag p99 (open model only), ms. */
  lagP99: number | null;
  /** Generator CPU per request or iteration, µs. */
  cpuUsPerReq: number;
  maxElu: number;
  dropped: number;
  errors: number;
  warnings: string[];
  /** Target CPU in % of one core over the step (same-host target only). */
  targetCpuPct: number | null;
  /** 1-minute load average when the step ended. */
  loadAvg: number;
}

interface HarnessSummary {
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

/** The `RESULT {json}` line printed by `bench.ts` (fields this file uses). */
export interface HarnessResult {
  rps: number;
  errors: number;
  non2xx: number;
  latency: HarnessSummary;
  corrected: HarnessSummary | null;
  schedLag: HarnessSummary | null;
  unfinished: number | null;
  cpuUsPerRequest: number;
  eluMax: number;
}

/** One line of `engine.mjs --json` (fields this file uses). */
export interface EngineRow {
  rate: number;
  workers: number;
  vus: number;
  throughput: number;
  dropped: number;
  failed: number;
  requestsFailed: number;
  cpuUsPerIteration: number;
  service: HarnessSummary;
  corrected: HarnessSummary;
  scheduleLag: HarnessSummary;
  maxElu: number;
  warnings: string[];
}

/** Finds and parses the `RESULT {json}` line in `bench.ts` output. */
export function parseHarnessOutput(stdout: string): HarnessResult {
  const line = stdout.split('\n').find((s) => s.startsWith('RESULT '));
  if (!line) throw new Error(`no RESULT line in harness output:\n${stdout}`);
  return JSON.parse(line.slice('RESULT '.length)) as HarnessResult;
}

type Extra = Pick<StepResult, 'step' | 'repeat' | 'targetCpuPct' | 'loadAvg'>;

export function fromHarness(r: HarnessResult, extra: Extra): StepResult {
  return {
    ...extra,
    rate: r.rps,
    p50: r.latency.p50Ms,
    p95: r.latency.p95Ms,
    p99: r.latency.p99Ms,
    correctedP95: r.corrected?.p95Ms ?? null,
    lagP99: r.schedLag?.p99Ms ?? null,
    cpuUsPerReq: r.cpuUsPerRequest,
    maxElu: r.eluMax,
    dropped: r.unfinished ?? 0,
    errors: r.errors + r.non2xx,
    warnings: [],
  };
}

export function engineStepName(row: Pick<EngineRow, 'rate' | 'workers' | 'vus'>): string {
  return `engine ${row.rate}/s x ${row.workers} worker${row.workers === 1 ? '' : 's'}, ${row.vus} VUs`;
}

export function fromEngine(row: EngineRow, extra: Omit<Extra, 'step'>): StepResult {
  return {
    ...extra,
    step: engineStepName(row),
    rate: row.throughput,
    p50: row.service.p50Ms,
    p95: row.service.p95Ms,
    p99: row.service.p99Ms,
    correctedP95: row.corrected.p95Ms,
    lagP99: row.scheduleLag.p99Ms,
    cpuUsPerReq: row.cpuUsPerIteration,
    maxElu: row.maxElu,
    dropped: row.dropped,
    errors: row.failed + row.requestsFailed,
    warnings: row.warnings,
  };
}

/** Median of the values (mean of the middle two for an even count); NaN when empty. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((x, y) => x - y);
  const mid = s.length >> 1;
  return s.length % 2 ? (s[mid] ?? Number.NaN) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

function fmt(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 100) return String(Math.round(v));
  return String(Number(v.toFixed(digits)));
}

/** `median (min–max)`, or a single value for one run. */
export function medianRange(values: readonly (number | null)[], digits = 2): string {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x));
  if (v.length === 0) return '—';
  const m = fmt(median(v), digits);
  if (v.length === 1) return m;
  return `${m} (${fmt(Math.min(...v), digits)}–${fmt(Math.max(...v), digits)})`;
}

/** Steps in first-seen order with their results. */
export function groupBySteps(results: readonly StepResult[]): Map<string, StepResult[]> {
  const out = new Map<string, StepResult[]>();
  for (const r of results) {
    const list = out.get(r.step);
    if (list) list.push(r);
    else out.set(r.step, [r]);
  }
  return out;
}

export const FLOOR_STEP = 'floor: harness, 1 VU closed, no think';
export const HARNESS_OPEN_STEP = 'harness (bare node:http) open 5000/s, 1 worker';
export const HARNESS_CLOSED_STEP = 'harness (bare node:http) closed, 5000 VUs, 1 s think, 1 worker';

export interface Assessment {
  /** Every 5,000/s engine run held ≥ 99 % of the rate without dropping. */
  engineHolds5000: boolean | null;
  /** Median engine service p95 at 5,000/s on one worker, ms. */
  engineP95: number;
  floorP95: number;
  harnessP95: number;
  /** Engine p95 − floor p95 (overhead under the PRD reading: reported p95 vs the idle floor). */
  overVsFloor: number;
  /** Engine p95 − bare-client p95 at the same rate (cost the engine adds to the bare client). */
  overVsHarness: number;
  /** The bare harness held 5,000 VUs at ≥ 4,950 req/s in every repeat. */
  harnessHolds5000Vus: boolean | null;
}

export function assess(results: readonly StepResult[]): Assessment {
  const steps = groupBySteps(results);
  const p95 = (step: string): number => median((steps.get(step) ?? []).map((r) => r.p95));
  const engine5000 = [...steps.entries()].filter(([s]) => s.startsWith('engine 5000/s'));
  const engineOne = engine5000.find(([s]) => s.includes('x 1 worker,'))?.[1] ?? [];
  const all5000 = engine5000.flatMap(([, rs]) => rs);
  const closed = steps.get(HARNESS_CLOSED_STEP) ?? [];
  const engineP95 = median(engineOne.map((r) => r.p95));
  const floorP95 = p95(FLOOR_STEP);
  const harnessP95 = p95(HARNESS_OPEN_STEP);
  return {
    engineHolds5000:
      all5000.length === 0 ? null : all5000.every((r) => r.rate >= 4950 && r.dropped === 0),
    engineP95,
    floorP95,
    harnessP95,
    overVsFloor: engineP95 - floorP95,
    overVsHarness: engineP95 - harnessP95,
    harnessHolds5000Vus: closed.length === 0 ? null : closed.every((r) => r.rate >= 4950),
  };
}

const yesNo = (b: boolean | null): string => (b === null ? 'not run' : b ? 'yes' : 'no');

/** Markdown summary: host, one row per step (median and range over repeats), PERF-5 checks. */
export function renderSummary(
  host: Readonly<Record<string, string | number>>,
  results: readonly StepResult[],
): string {
  const lines: string[] = ['## Reference load benchmark (P0-22)', ''];
  for (const [k, v] of Object.entries(host)) lines.push(`- ${k}: ${v}`);
  lines.push(
    '',
    'Median (min–max) over repeats. Latencies in ms; service = request time. Gen CPU = load',
    'generator process CPU per request/iteration (engine: incl. worker start-up).',
    '',
    '| Step | Runs | Rate /s | p50 | p95 | p99 | Corrected p95 | Lag p99 | Gen CPU µs | Max ELU | Target CPU % | Dropped | Errors | Runs with warnings |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const [step, rs] of groupBySteps(results)) {
    const warned = rs.filter((r) => r.warnings.length > 0);
    const kinds = [...new Set(warned.flatMap((r) => r.warnings.map((w) => w.split('#')[0])))];
    lines.push(
      `| ${step} | ${rs.length} | ${medianRange(
        rs.map((r) => r.rate),
        0,
      )} | ${medianRange(rs.map((r) => r.p50))} | ${medianRange(rs.map((r) => r.p95))} | ${medianRange(
        rs.map((r) => r.p99),
      )} | ${medianRange(rs.map((r) => r.correctedP95))} | ${medianRange(
        rs.map((r) => r.lagP99),
      )} | ${medianRange(
        rs.map((r) => r.cpuUsPerReq),
        1,
      )} | ${medianRange(rs.map((r) => r.maxElu))} | ${medianRange(
        rs.map((r) => r.targetCpuPct),
        0,
      )} | ${rs.reduce((n, r) => n + r.dropped, 0)} | ${rs.reduce((n, r) => n + r.errors, 0)} | ${
        warned.length
      }${kinds.length ? ` (${kinds.join(', ')})` : ''} |`,
    );
  }
  const a = assess(results);
  lines.push(
    '',
    '### PERF-5 checks (read with the host notes above)',
    '',
    `- Engine held 5,000 iterations/s without dropping in every 5,000/s run: **${yesNo(a.engineHolds5000)}**`,
    `- Bare harness held 5,000 VUs (1 s think) at ≥ 4,950 req/s in every repeat: **${yesNo(a.harnessHolds5000Vus)}** (the engine has no closed/VU model yet, PERF-2)`,
    `- Engine service p95 at 5,000/s on 1 worker: **${fmt(a.engineP95, 3)} ms**; idle floor p95 ${fmt(
      a.floorP95,
      3,
    )} ms; bare client p95 at 5,000/s ${fmt(a.harnessP95, 3)} ms`,
    `- Overhead on p95 vs the idle floor: **${fmt(a.overVsFloor, 3)} ms** (target < 1 ms: ${
      Number.isFinite(a.overVsFloor) ? (a.overVsFloor < 1 ? 'met' : 'NOT met') : 'not measured'
    }); vs the bare client at the same rate: ${fmt(a.overVsHarness, 3)} ms`,
  );
  return `${lines.join('\n')}\n`;
}

// ---- two-host CI run (.github/workflows/benchmark.yml) ------------------------------------

const targetPrefix = (attempt: number | string): string => `bench-target-${attempt}--`;

/**
 * Artifact name the target job uploads to announce its address: jobs of one workflow run cannot
 * pass outputs to a job that is already running, but artifacts are listed as soon as they are
 * uploaded. `:` is not allowed in artifact names, so IPv6 colons become `_`. The name carries the
 * run attempt (`GITHUB_RUN_ATTEMPT`): a re-run still lists the earlier attempts' artifacts, and
 * must not pick up their (possibly stale) address.
 */
export function targetArtifactName(
  address: string,
  port: number | string,
  attempt: number | string,
): string {
  if (!/^[A-Za-z0-9.:-]+$/.test(address)) throw new Error(`bad target address: "${address}"`);
  return `${targetPrefix(attempt)}${address.replace(/:/g, '_')}--${port}`;
}

/**
 * The target URL announced by `targetArtifactName` in the given run attempt, or `null` for any
 * other artifact (including another attempt's announcement).
 */
export function targetUrlFromArtifact(name: string, attempt: number | string): string | null {
  const prefix = targetPrefix(attempt);
  if (!name.startsWith(prefix)) return null;
  const rest = name.slice(prefix.length);
  const cut = rest.lastIndexOf('--');
  if (cut <= 0) return null;
  const address = rest.slice(0, cut).replace(/_/g, ':');
  const port = rest.slice(cut + 2);
  if (!/^\d+$/.test(port)) return null;
  return `http://${address.includes(':') ? `[${address}]` : address}:${port}`;
}

/** Artifact the load-generator job uploads when it ends, in the given run attempt. */
export function doneArtifactName(attempt: number | string): string {
  return `bench-done-${attempt}`;
}
