/**
 * Cloud experiment E1 (P0-23, docs/design/cloud-farms.md "E1 runbook"). Runs the P0-09 start-up
 * procedure stage by stage against one device and records which stage worked and how long it took:
 * install, `am instrument` up to the ready line, `adb forward`, `hello`, `session.start`, then
 * `tree.get` and `device.info` round trips. Unlike `spike.ts`, a failed stage does not abort
 * without a report: the report says which link of the chain broke, which is the point of E1.
 *
 * ```
 * node packages/android/dist/e1.js probe --provider aws-device-farm --serial <serial> \
 *   [--agent-apk agent-debug.apk] [--iterations 30] [--out e1-aws-device-farm.json]
 * node packages/android/dist/e1.js report e1-aws-device-farm.json e1-google-ddp.json
 * ```
 *
 * The report holds no token, no screen content and no credentials: only timings, sizes, node
 * counts and the device description from `hello`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  Adb,
  AGENT_PACKAGE,
  buildInstrumentArgs,
  DEFAULT_DEVICE_PORT,
  LEGACY_TEST_PACKAGE,
  maskSecrets,
} from './adb.js';
import { AgentClient, type AgentClientOptions, type CallStats } from './client.js';
import { createLineMasker, generateToken, waitForReady, type LauncherAdb } from './launcher.js';
import type { HelloResult } from './protocol.js';
import { summarize, type Summary } from './stats.js';

/** Version tag of the E1 report format. */
export const E1_SCHEMA = 'prism-e1/1';

/** The stages of the P0-09 procedure, in order. */
export const E1_STAGES = [
  'install',
  'amInstrument',
  'adbForward',
  'hello',
  'sessionStart',
  'treeGet',
  'deviceInfo',
] as const;

export type E1StageName = (typeof E1_STAGES)[number];

/** Outcome of one stage. `ms` is wall time on the host for the stage as a whole. */
export interface E1Stage {
  name: E1StageName;
  status: 'ok' | 'failed' | 'skipped';
  ms?: number;
  /** Masked error message when `status` is `failed`. */
  error?: string;
}

/** Latency series for one repeated command (after one warm-up call that is not counted). */
export interface E1Series {
  roundTripMs: Summary;
  agentMs: Summary;
  /** `roundTripMs − agentMs` per call: the cost of the farm's host↔device link. */
  transportMs: Summary;
  wireBytes: Summary;
}

/** The JSON an E1 probe writes. */
export interface E1Report {
  schema: typeof E1_SCHEMA;
  provider: string;
  date: string;
  /** adb serial the probe used (as the farm exposed it). */
  serial?: string;
  device?: HelloResult['device'];
  agent?: HelloResult['agent'];
  iterations: number;
  stages: E1Stage[];
  treeGet?: E1Series & { nodeCount: Summary };
  deviceInfo?: E1Series;
  /** True when every stage that ran succeeded and none was skipped for a failure. */
  ok: boolean;
}

/** The part of {@link AgentClient} the probe uses; tests pass a fake. */
export type ProbeClient = Pick<
  AgentClient,
  'hello' | 'sessionStart' | 'sessionStop' | 'treeGet' | 'command' | 'close' | 'lastStats'
>;

export interface E1ProbeOptions {
  adb: LauncherAdb;
  /** Free-form provider label, for example `aws-device-farm` or `google-ddp`. */
  provider: string;
  /** Installed with `adb install -r -t` when given; otherwise the install stage is skipped. */
  agentApk?: string;
  /** Measured calls per series. Default 30. */
  iterations?: number;
  devicePort?: number;
  /** Default 60 s: farm devices can be slower to start than a local emulator. */
  readyTimeoutMs?: number;
  log?: (line: string) => void;
  createClient?: (opts: AgentClientOptions) => ProbeClient;
}

function series(stats: readonly CallStats[]): E1Series {
  const agent = stats.map((s) => s.timing?.durationMs ?? NaN);
  return {
    roundTripMs: summarize(stats.map((s) => s.roundTripMs)),
    agentMs: summarize(agent),
    transportMs: summarize(stats.map((s, i) => s.roundTripMs - (agent[i] ?? NaN))),
    wireBytes: summarize(stats.map((s) => s.wireBytes)),
  };
}

/**
 * Runs the E1 probe against one device and returns the report. Never throws for a failed stage:
 * the failure is recorded, later stages are marked `skipped`, and the agent is torn down.
 *
 * @example
 * ```ts
 * const report = await runE1Probe({
 *   adb: new Adb({ serial: process.env.DEVICEFARM_DEVICE_UDID }),
 *   provider: 'aws-device-farm',
 *   agentApk: 'agent-debug.apk',
 * });
 * console.log(report.ok, report.stages);
 * ```
 */
export async function runE1Probe(opts: E1ProbeOptions): Promise<E1Report> {
  const { adb } = opts;
  const log = opts.log ?? ((): void => undefined);
  const n = opts.iterations ?? 30;
  const devicePort = opts.devicePort ?? DEFAULT_DEVICE_PORT;
  const createClient = opts.createClient ?? ((o: AgentClientOptions) => new AgentClient(o));
  const token = generateToken();
  adb.addSecret(token);

  const report: E1Report = {
    schema: E1_SCHEMA,
    provider: opts.provider,
    date: new Date().toISOString(),
    ...(adb.serial !== undefined ? { serial: adb.serial } : {}),
    iterations: n,
    stages: [],
    ok: false,
  };
  let failed = false;
  const stage = async <T>(name: E1StageName, fn: () => Promise<T>): Promise<T | undefined> => {
    if (failed) {
      report.stages.push({ name, status: 'skipped' });
      return undefined;
    }
    const t0 = performance.now();
    try {
      const value = await fn();
      report.stages.push({ name, status: 'ok', ms: Math.round(performance.now() - t0) });
      return value;
    } catch (e) {
      failed = true;
      const error = maskSecrets(e instanceof Error ? e.message : String(e), [token]);
      report.stages.push({ name, status: 'failed', ms: Math.round(performance.now() - t0), error });
      log(`${name} failed: ${error}`);
      return undefined;
    }
  };

  let child: ReturnType<LauncherAdb['spawn']> | undefined;
  let hostPort: number | undefined;
  let client: ProbeClient | undefined;
  try {
    if (opts.agentApk) {
      const apk = opts.agentApk;
      await stage('install', async () => {
        await adb.uninstall(LEGACY_TEST_PACKAGE).catch(() => undefined);
        log(`installing ${apk}`);
        await adb.install(apk);
      });
    } else {
      report.stages.push({ name: 'install', status: 'skipped' });
    }

    const ready = await stage('amInstrument', async () => {
      await adb.forceStop(AGENT_PACKAGE);
      const args = buildInstrumentArgs({ token, devicePort });
      log(maskSecrets(`adb ${adb.argsFor(args).join(' ')}`, [token]));
      child = adb.spawn(args);
      const stderr = createLineMasker([token], log);
      child.stderr.on('data', (d: Buffer) => stderr.push(d));
      child.stderr.on('end', () => stderr.flush());
      const r = await waitForReady(child.stdout, opts.readyTimeoutMs ?? 60_000, [token], log);
      const stdout = createLineMasker([token], log);
      child.stdout.on('data', (d: Buffer) => stdout.push(d));
      child.stdout.on('end', () => stdout.flush());
      return r;
    });

    hostPort = await stage('adbForward', () => adb.forward(ready?.port ?? devicePort));

    const hello = await stage('hello', async () => {
      client = createClient({ hostPort: hostPort ?? 0, token });
      const h = await client.hello();
      if (ready && h.agent.instanceId !== ready.instanceId) {
        throw new Error(
          `hello came from agent ${h.agent.instanceId}, expected ${ready.instanceId}`,
        );
      }
      return h;
    });
    if (hello) {
      report.device = {
        ...hello.device,
        ...(adb.serial !== undefined ? { serial: adb.serial } : {}),
      };
      report.agent = hello.agent;
    }

    await stage('sessionStart', async () => client?.sessionStart());

    await stage('treeGet', async () => {
      const c = client as ProbeClient;
      await c.treeGet(); // warm-up, not counted
      const stats: CallStats[] = [];
      const counts: number[] = [];
      for (let i = 0; i < n; i++) {
        const snap = await c.treeGet();
        if (c.lastStats) stats.push(c.lastStats);
        counts.push(snap.nodeCount);
      }
      report.treeGet = { ...series(stats), nodeCount: summarize(counts) };
    });

    await stage('deviceInfo', async () => {
      const c = client as ProbeClient;
      await c.command('device.info'); // warm-up, not counted
      const stats: CallStats[] = [];
      for (let i = 0; i < n; i++) {
        await c.command('device.info');
        if (c.lastStats) stats.push(c.lastStats);
      }
      report.deviceInfo = series(stats);
    });
  } finally {
    // Tear down in reverse order; every step is best effort.
    try {
      await client?.sessionStop();
    } catch {
      // The agent may already be gone.
    }
    client?.close();
    if (hostPort !== undefined) await adb.removeForward(hostPort).catch(() => undefined);
    await adb.forceStop(AGENT_PACKAGE).catch(() => undefined);
    child?.kill();
  }
  report.ok = !failed;
  return report;
}

const fmt = (x: number | undefined): string =>
  x === undefined || !Number.isFinite(x) ? '–' : String(Math.round(x * 10) / 10);

/**
 * Renders E1 reports as the Markdown rows of the results template in
 * docs/design/cloud-farms.md ("E1 results"), one column per provider.
 *
 * @example
 * ```ts
 * const md = formatE1Markdown([awsReport, ddpReport]);
 * ```
 */
export function formatE1Markdown(reports: readonly E1Report[]): string {
  const head = `| Measurement | ${reports.map((r) => r.provider).join(' | ')} |`;
  const sep = `| --- | ${reports.map(() => '---').join(' | ')} |`;
  const row = (label: string, cell: (r: E1Report) => string): string =>
    `| ${label} | ${reports.map(cell).join(' | ')} |`;
  const stageCell =
    (name: E1StageName) =>
    (r: E1Report): string => {
      const s = r.stages.find((x) => x.name === name);
      if (!s) return '–';
      if (s.status === 'ok') return `ok (${fmt(s.ms)} ms)`;
      if (s.status === 'skipped') return 'skipped';
      return `**failed**: ${(s.error ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 200)}`;
    };
  const medP95 = (s: Summary | undefined): string => (s ? `${fmt(s.median)} / ${fmt(s.p95)}` : '–');
  const lines = [
    head,
    sep,
    row('Date (UTC)', (r) => r.date.slice(0, 16).replace('T', ' ')),
    row('Device', (r) =>
      r.device
        ? `${r.device.model}, Android ${r.device.osVersion} (API ${r.device.apiLevel ?? '?'}), ${r.device.emulator ? 'virtual' : 'physical'}`
        : '–',
    ),
    row('Agent', (r) => (r.agent ? `${r.agent.name} ${r.agent.version}` : '–')),
    row('Install agent APK (`adb install -r -t`)', stageCell('install')),
    row('`am instrument` to ready line', stageCell('amInstrument')),
    row('`adb forward tcp:0 tcp:7100`', stageCell('adbForward')),
    row('`hello`', stageCell('hello')),
    row('`session.start`', stageCell('sessionStart')),
    row('`tree.get` series', stageCell('treeGet')),
    row('`device.info` series', stageCell('deviceInfo')),
    row('`tree.get` round trip, median / p95 ms', (r) => medP95(r.treeGet?.roundTripMs)),
    row('`tree.get` agent time, median / p95 ms', (r) => medP95(r.treeGet?.agentMs)),
    row('`tree.get` transport, median / p95 ms', (r) => medP95(r.treeGet?.transportMs)),
    row('`tree.get` nodes / wire bytes, median', (r) =>
      r.treeGet ? `${fmt(r.treeGet.nodeCount.median)} / ${fmt(r.treeGet.wireBytes.median)}` : '–',
    ),
    row('`device.info` round trip, median / p95 ms', (r) => medP95(r.deviceInfo?.roundTripMs)),
    row('`device.info` transport, median / p95 ms', (r) => medP95(r.deviceInfo?.transportMs)),
    row('Iterations per series', (r) => String(r.iterations)),
    row('Verdict', (r) => (r.ok ? '**pass**' : '**fail**')),
  ];
  return lines.join('\n') + '\n';
}

/** Checks that `value` looks like an E1 report, so `report` fails clearly on a wrong file. */
export function parseE1Report(value: unknown, source = 'input'): E1Report {
  const r = value as Partial<E1Report> | null;
  if (!r || typeof r !== 'object' || r.schema !== E1_SCHEMA || !Array.isArray(r.stages)) {
    throw new Error(`${source} is not an E1 report (expected schema ${E1_SCHEMA})`);
  }
  return r as E1Report;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'report') {
    const reports = rest.map((f) => parseE1Report(JSON.parse(readFileSync(f, 'utf8')), f));
    if (reports.length === 0) throw new Error('report: give one or more E1 report files');
    process.stdout.write(formatE1Markdown(reports));
    return 0;
  }
  if (command !== 'probe') {
    throw new Error('Usage: e1.js probe --provider <name> [options] | e1.js report <file>...');
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      provider: { type: 'string' },
      serial: { type: 'string' },
      'agent-apk': { type: 'string' },
      iterations: { type: 'string', default: '30' },
      'ready-timeout-ms': { type: 'string', default: '60000' },
      out: { type: 'string' },
    },
  });
  if (!values.provider) throw new Error('--provider is required');
  const iterations = Number(values.iterations);
  if (!Number.isInteger(iterations) || iterations < 1)
    throw new Error('--iterations must be a positive integer');
  const readyTimeoutMs = Number(values['ready-timeout-ms']);
  if (!(readyTimeoutMs > 0)) throw new Error('--ready-timeout-ms must be > 0');
  const adb = new Adb(values.serial !== undefined ? { serial: values.serial } : {});
  const report = await runE1Probe({
    adb,
    provider: values.provider,
    iterations,
    readyTimeoutMs,
    ...(values['agent-apk'] !== undefined ? { agentApk: values['agent-apk'] } : {}),
    log: (line) => console.error(`[e1] ${line}`),
  });
  const json = JSON.stringify(report, null, 2);
  if (values.out) writeFileSync(values.out, json);
  console.log(json);
  return report.ok ? 0 : 1;
}

// Run only when executed directly, not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exitCode = 2;
    },
  );
}
