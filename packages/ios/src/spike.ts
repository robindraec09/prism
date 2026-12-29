/**
 * P0-10 harness: boots a simulator, builds and starts the XCTest runner, talks to it, measures
 * tree dump and tap latency, and runs the z-order probes of protocol.md §9.2. macOS with Xcode
 * only. See packages/ios/README.md and docs/design/ios-runner.md.
 *
 * ```
 * node packages/ios/dist/spike.js --project-dir packages/ios-runner --build \
 *   [--udid <udid> | --device-name "iPhone 15"] [--oldest-runtime] [--iterations 30] [--compare-public-api] \
 *   [--skip-zorder] [--out results.json] [--summary summary.md] [--log xcodebuild.log]
 * ```
 */
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { CallStats, RunnerClient } from './client.js';
import { AgentError } from './protocol.js';
import { launchRunner, type RunningRunner } from './launcher.js';
import {
  centerOf,
  findByTestId,
  walk,
  type Point,
  type Snapshot,
  type UiNode,
} from './protocol.js';
import { pickSimulator, Simctl } from './simctl.js';
import { summarize, type Summary } from './stats.js';
import { buildForTestingArgs, FIXTURE_APP_ID } from './xcodebuild.js';
import {
  evaluateProbe,
  parseLastHit,
  PROBES,
  type ProbeOutcome,
  type ProbeSpec,
  type RecordedTouch,
} from './zorder.js';

interface Series {
  roundTripMs: Summary;
  agentMs: Summary;
  captureMs?: Summary;
  jsonBytes: Summary;
  nodeCount?: Summary;
}

function series(
  stats: CallStats[],
  extra: { nodeCounts?: number[]; captureMs?: number[] } = {},
): Series {
  const s: Series = {
    roundTripMs: summarize(stats.map((x) => x.roundTripMs)),
    agentMs: summarize(stats.map((x) => x.timing?.durationMs ?? NaN)),
    jsonBytes: summarize(stats.map((x) => x.jsonBytes)),
  };
  if (extra.captureMs) s.captureMs = summarize(extra.captureMs);
  if (extra.nodeCounts) s.nodeCount = summarize(extra.nodeCounts);
  return s;
}

/** Runs a command, appending its output to the log; rejects on a non-zero exit. */
function run(file: string, args: string[], cwd: string, log: string): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const started = performance.now();
    appendFileSync(log, `\n$ ${file} ${args.join(' ')}\n`);
    const child = spawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (c: Buffer) => appendFileSync(log, c));
    child.stderr.on('data', (c: Buffer) => appendFileSync(log, c));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolvePromise(performance.now() - started);
      else reject(new Error(`${file} ${args[0] ?? ''} exited with ${String(code)}; see ${log}`));
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits until the runner's executor is free (after a `timeout`, protocol.md §4.2). */
async function waitIdle(client: RunnerClient, timeoutMs = 60_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if ((await client.health()).running === null) return;
    await sleep(250);
  }
}

/** One line per node of the first subtree with `role`: role, type, name, testId, bounds. */
function describeSubtree(root: UiNode, role: string): string {
  const start = [...walk(root)].find((w) => w.node.role === role)?.node;
  if (!start) return `No ${role} in the tree`;
  const out: string[] = [];
  const visit = (node: UiNode, depth: number): void => {
    const b = node.bounds;
    out.push(
      `${'  '.repeat(depth)}${node.role} ${node.nativeType} name=${JSON.stringify(node.name)} testId=${String(node.testId)} [${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}]`,
    );
    for (const c of node.children) visit(c, depth + 1);
  };
  visit(start, 0);
  return out.join('\n');
}

/** Polls `tree.get` until a node with `testId` exists. */
async function waitForTestId(
  client: RunnerClient,
  testId: string,
  timeoutMs = 15_000,
): Promise<Snapshot> {
  const deadline = performance.now() + timeoutMs;
  let last: Snapshot | undefined;
  while (performance.now() < deadline) {
    last = await client.treeGet();
    if (findByTestId(last.root, testId)) return last;
    await sleep(250);
  }
  const ids = last ? [...walk(last.root)].map((w) => w.node.testId).filter((x) => x !== null) : [];
  throw new Error(
    `${testId} did not appear within ${timeoutMs} ms; testIds seen: ${ids.join(', ')}`,
  );
}

/** Commands that time out during a measurement: counted, then the loop goes on (CI stalls). */
interface Stalls {
  count: number;
  where: string[];
}

/** Runs one measured call; a `timeout` is counted as a stall instead of ending the run. */
async function sample<T>(
  client: RunnerClient,
  stalls: Stalls,
  what: string,
  fn: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof AgentError) || e.code !== 'timeout') throw e;
    stalls.count++;
    stalls.where.push(what);
    await waitIdle(client);
    return undefined;
  }
}

async function measureLatency(client: RunnerClient, n: number): Promise<Record<string, unknown>> {
  await client.sessionStart(
    { app: { id: FIXTURE_APP_ID, args: ['-prismScenario', 'basic'] } },
    { replace: true, timeoutMs: 60_000 },
  );
  const first = await waitForTestId(client, 'fixture.tapMe');
  const button = findByTestId(first.root, 'fixture.tapMe');
  if (!button) throw new Error('fixture.tapMe missing');
  const at = centerOf(button.bounds);
  const stalls: Stalls = { count: 0, where: [] };
  let landed = 0;

  const tree = async (params: Record<string, unknown>, label: string): Promise<Series> => {
    const stats: CallStats[] = [];
    const counts: number[] = [];
    const capture: number[] = [];
    await sample(client, stalls, `${label} warm-up`, () => client.treeGet(params));
    for (let i = 0; i < n; i++) {
      const s = await sample(client, stalls, label, () => client.treeGet(params));
      if (!s) continue;
      if (client.lastStats) stats.push(client.lastStats);
      counts.push(s.nodeCount);
      if (s.captureMs !== undefined) capture.push(s.captureMs);
    }
    return series(stats, { nodeCounts: counts, captureMs: capture });
  };
  const treeDefault = await tree({}, 'tree.get');
  const treeNoRaw = await tree({ include: { raw: false } }, 'tree.get without raw');

  const tapStats: CallStats[] = [];
  const submitMs: number[] = [];
  const confirmMs: number[] = [];
  if (await sample(client, stalls, 'tap warm-up', () => client.tap(at.x, at.y))) landed++;
  for (let i = 0; i < n; i++) {
    const r = await sample(client, stalls, 'tap', () => client.tap(at.x, at.y));
    if (!r) continue;
    landed++;
    if (client.lastStats) tapStats.push(client.lastStats);
    if (r.debug?.submitMs !== undefined) submitMs.push(r.debug.submitMs);
    if (r.debug?.confirmMs !== undefined) confirmMs.push(r.debug.confirmMs);
  }
  const findTap: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const s = await sample(client, stalls, 'find + tap: tree.get', () => client.treeGet());
    if (!s) continue;
    const b = findByTestId(s.root, 'fixture.tapMe');
    if (!b) throw new Error('fixture.tapMe missing during find + tap');
    const p = centerOf(b.bounds);
    if (!(await sample(client, stalls, 'find + tap: tap', () => client.tap(p.x, p.y)))) continue;
    landed++;
    findTap.push(performance.now() - t0);
  }
  // Every tap that answered must have landed. A tap that timed out may still land later, so
  // the check is only exact without stalls.
  await sleep(300);
  const after = await client.treeGet();
  const countText = findByTestId(after.root, 'fixture.count')?.name ?? null;
  return {
    point: at,
    treeGet: { default: treeDefault, noRaw: treeNoRaw },
    tap: series(tapStats),
    tapSynthesis: { submitMs: summarize(submitMs), confirmMs: summarize(confirmMs) },
    findTapMs: summarize(findTap),
    taps: { expected: `count:${landed}`, actual: countText },
    stalls,
  };
}

function readLastHit(path: string): RecordedTouch {
  const text = readFileSync(path, 'utf8');
  const parsed = parseLastHit(text);
  if (!parsed) throw new Error(`Unreadable touch record ${JSON.stringify(text)} in ${path}`);
  return parsed;
}

async function runProbes(
  client: RunnerClient,
  simctl: Simctl,
  udid: string,
  probes: readonly ProbeSpec[],
): Promise<ProbeOutcome[]> {
  const out: ProbeOutcome[] = [];
  for (const spec of probes) {
    let point: Point | undefined;
    try {
      await client.sessionStart(
        { app: { id: FIXTURE_APP_ID, args: ['-prismScenario', spec.scenario] } },
        { replace: true, timeoutMs: 60_000 },
      );
      await waitForTestId(client, spec.waitFor);
      await sleep(500); // let presentation animations end before the snapshot
      const snapshot = await client.treeGet();
      if (spec.name === 'tabbar.barOverContent')
        console.log(describeSubtree(snapshot.root, 'tablist'));
      point = spec.point(snapshot);
      if (!point) throw new Error('an element the probe needs is not in the tree');
      const file = join(
        await simctl.appDataContainer(udid, FIXTURE_APP_ID),
        'Documents',
        'prism-lastHit.txt',
      );
      const before = readLastHit(file);
      const tap = await client.tap(point.x, point.y);
      let actual = before;
      const deadline = performance.now() + 3_000;
      while (actual.n === before.n && performance.now() < deadline) {
        await sleep(100);
        actual = readLastHit(file);
      }
      const outcome = evaluateProbe(
        spec,
        snapshot,
        point,
        actual.n === before.n ? { id: '(no touch)', viewClass: '' } : actual,
      );
      if (tap.debug) outcome.tapDebug = tap.debug;
      if (actual.n === before.n) outcome.error = 'the fixture recorded no touch';
      console.log(
        `Probe ${spec.name}: predicted ${outcome.predictedKey}, actual ${outcome.actualKey}`,
      );
      out.push(outcome);
    } catch (e) {
      console.error(`Probe ${spec.name}: ${e instanceof Error ? e.message : String(e)}`);
      await waitIdle(client).catch(() => undefined);
      out.push({
        name: spec.name,
        scenario: spec.scenario,
        question: spec.question,
        point: point ?? null,
        predicted: null,
        predictedKey: '',
        actualKey: '',
        actualViewClass: '',
        actualPoint: null,
        agree: false,
        subjects: [],
        screen: { width: 0, height: 0, scale: 0, rotation: 0, orientation: '' },
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return out;
}

/** Markdown summary of the results, for the CI job summary and the design note. */
export function summaryMarkdown(r: Record<string, unknown>): string {
  const pt = (p: Point | null): string => (p ? `${Math.round(p.x)},${Math.round(p.y)}` : '—');
  const lines: string[] = ['## P0-10 iOS runner spike', ''];
  const env = r['environment'] as Record<string, unknown> | undefined;
  if (env) lines.push(`Environment: \`${JSON.stringify(env)}\``, '');
  const fmt = (s: Summary | undefined): string =>
    s ? `median ${s.median}, p95 ${s.p95}, min ${s.min}, max ${s.max} (n=${s.n})` : 'n/a';
  for (const key of ['privateApi', 'publicApi', 'privateApiHold0']) {
    const m = r[key] as Record<string, unknown> | undefined;
    if (!m) continue;
    const lat = m['latency'] as Record<string, unknown> | undefined;
    lines.push(
      `### ${{ privateApi: 'Private XCTest API on (quiescence off, synthesised taps)', publicApi: 'Public XCTest API only', privateApiHold0: 'Private XCTest API, 0 ms tap hold' }[key] ?? key}`,
      '',
    );
    lines.push(
      `- runner startup: ${String(m['startupMs'])} ms; capabilities ${JSON.stringify(m['capabilities'])}`,
    );
    for (const k of ['error', 'latencyError']) {
      if (m[k] !== undefined) lines.push(`- **${k}**: ${String(m[k])}`);
    }
    if (lat) {
      const tree = lat['treeGet'] as Record<string, Series>;
      lines.push(`- tree.get round trip (ms): ${fmt(tree['default']?.roundTripMs)}`);
      lines.push(`- tree.get XCTest snapshot (ms): ${fmt(tree['default']?.captureMs)}`);
      lines.push(
        `- tree.get nodes: ${fmt(tree['default']?.nodeCount)}; JSON bytes ${fmt(tree['default']?.jsonBytes)}`,
      );
      lines.push(`- tree.get without raw, round trip (ms): ${fmt(tree['noRaw']?.roundTripMs)}`);
      lines.push(
        `- action.tap round trip (ms): ${fmt((lat['tap'] as Series | undefined)?.roundTripMs)}`,
      );
      lines.push(
        `- find + tap (tree.get, host match, tap) (ms): ${fmt(lat['findTapMs'] as Summary)}`,
      );
      lines.push(`- taps landed: ${JSON.stringify(lat['taps'])}`);
      lines.push(`- commands over 30 s (stalls): ${JSON.stringify(lat['stalls'])}`);
      const synth = lat['tapSynthesis'] as Record<string, Summary> | undefined;
      if (synth?.['confirmMs']?.n) {
        lines.push(`- tap synthesis, submit (ms): ${fmt(synth['submitMs'])}`);
        lines.push(`- tap synthesis, confirmed (ms): ${fmt(synth['confirmMs'])}`);
      }
    }
    lines.push('');
  }
  for (const key of ['zorder', 'zorderPublicApi']) {
    const probes = r[key] as ProbeOutcome[] | undefined;
    if (!probes) continue;
    {
      lines.push(
        key === 'zorder' ? '### Z-order probes (§9.2)' : '### Landscape probes, public API',
        '',
        '| Probe | Point | Predicted | UIKit delivered to | Touch at | Agree | Snapshot order |',
        '| --- | --- | --- | --- | --- | --- | --- |',
      );
      for (const p of probes) {
        const order = p.subjects.map((s) => `${s.testId}@${s.index ?? 'absent'}`).join(', ');
        lines.push(
          `| ${p.name} | ${pt(p.point)} | ${p.error ? `error: ${p.error}` : p.predictedKey} | ${p.actualKey} (${p.actualViewClass}) | ${pt(p.actualPoint)} | ${p.error ? '—' : p.agree ? 'yes' : '**no**'} | ${order} |`,
        );
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'project-dir': { type: 'string', default: 'packages/ios-runner' },
      'derived-data': { type: 'string' },
      build: { type: 'boolean', default: false },
      udid: { type: 'string' },
      'device-name': { type: 'string' },
      'oldest-runtime': { type: 'boolean', default: false },
      iterations: { type: 'string', default: '30' },
      'compare-public-api': { type: 'boolean', default: false },
      'tap-hold-experiment': { type: 'boolean', default: false },
      'skip-zorder': { type: 'boolean', default: false },
      out: { type: 'string', default: 'p0-10-results.json' },
      summary: { type: 'string' },
      log: { type: 'string', default: 'p0-10-xcodebuild.log' },
    },
  });
  const projectDir = resolve(values['project-dir']);
  const log = resolve(values.log);
  writeFileSync(log, '');
  const n = Number(values.iterations);
  const simctl = new Simctl();
  const results: Record<string, unknown> = {};

  const devices = await simctl.list();
  const sim = values.udid
    ? devices.find((d) => d.udid === values.udid)
    : pickSimulator(devices, {
        ...(values['device-name'] ? { name: values['device-name'] } : {}),
        ...(values['oldest-runtime'] ? { runtime: 'oldest' as const } : {}),
      });
  if (!sim) throw new Error('No available iPhone simulator on iOS 16 or later');
  const bootStart = performance.now();
  await simctl.boot(sim.udid);
  results['environment'] = {
    simulator: sim.name,
    runtime: sim.runtime,
    udid: sim.udid,
    bootMs: Math.round(performance.now() - bootStart),
  };
  console.log(`Simulator: ${sim.name} (${sim.runtime}) ${sim.udid}`);

  const buildOpts = {
    projectDir,
    ...(values['derived-data'] ? { derivedDataPath: resolve(values['derived-data']) } : {}),
  };
  if (values.build) {
    const genMs = await run('xcodegen', ['generate', '--spec', 'project.yml'], projectDir, log);
    const buildMs = await run('xcodebuild', buildForTestingArgs(buildOpts), projectDir, log);
    results['build'] = { xcodegenMs: Math.round(genMs), buildForTestingMs: Math.round(buildMs) };
    console.log(`Built in ${Math.round(buildMs)} ms`);
  }

  const session = async (
    privateApi: boolean,
    iterations: number,
    probes: readonly ProbeSpec[],
    tapHoldMs?: number,
  ): Promise<Record<string, unknown>> => {
    let runner: RunningRunner | undefined;
    const r: Record<string, unknown> = {};
    try {
      runner = await launchRunner({
        ...buildOpts,
        udid: sim.udid,
        privateApi,
        // CI virtual machines sometimes stall XCTest for over 10 s; measurements count those
        // as stalls instead of failing (§5 of docs/design/ios-runner.md).
        commandTimeoutMs: 30_000,
        ...(tapHoldMs !== undefined ? { tapHoldMs } : {}),
        onLine: (line) => appendFileSync(log, `${line}\n`),
      });
      r['startupMs'] = Math.round(runner.startupMs);
      r['capabilities'] = runner.hello.capabilities;
      r['device'] = runner.hello.device;
      r['diagnostics'] = runner.hello.diagnostics;
      // A private-API session that silently fell back to public API would make its numbers
      // meaningless: fail loudly instead (the signatures are in the diagnostics).
      if (privateApi && runner.hello.diagnostics?.['tap'] !== 'synthesized') {
        throw new Error(
          `private API unavailable, runner fell back to public API: ${JSON.stringify(runner.hello.diagnostics?.['privateSignatures'])}`,
        );
      }
      console.log(
        `Runner up in ${r['startupMs']} ms (private API ${privateApi ? 'on' : 'off'}), ${runner.hello.device.osVersion}`,
      );

      // A system screen: springboard, no app (also shows how the runner sees system UI).
      await runner.client.sessionStart({}, { replace: true });
      const sb = await runner.client.treeGet();
      r['springboard'] = {
        nodeCount: sb.nodeCount,
        stats: runner.client.lastStats,
        captureMs: sb.captureMs,
        screen: sb.screen,
      };
      const launch = await runner.client.sessionStart(
        { app: { id: FIXTURE_APP_ID, args: ['-prismScenario', 'basic'] } },
        { replace: true, timeoutMs: 60_000 },
      );
      r['appLaunchMs'] = launch.launchMs;
      try {
        r['latency'] = await measureLatency(runner.client, iterations);
        console.log(`Latency measured: ${JSON.stringify(r['latency'])}`);
        writeFileSync(
          resolve(values.out + `.tree-${privateApi ? 'private' : 'public'}.json`),
          JSON.stringify(await runner.client.treeGet(), null, 2),
        );
      } catch (e) {
        r['latencyError'] = e instanceof Error ? e.message : String(e);
        console.error(`Latency: ${String(r['latencyError'])}`);
        await waitIdle(runner.client);
      }
      if (probes.length > 0) r['zorder'] = await runProbes(runner.client, simctl, sim.udid, probes);
    } catch (e) {
      r['error'] = e instanceof Error ? e.message : String(e);
      console.error(r['error']);
    } finally {
      await runner?.stop();
    }
    return r;
  };

  const off = await session(true, n, values['skip-zorder'] ? [] : PROBES);
  results['zorder'] = off['zorder'];
  delete off['zorder'];
  results['privateApi'] = off;
  if (values['compare-public-api']) {
    // Landscape probes again on public API: tells a coordinate bug in the synthesised path from
    // one in the tree.
    const pub = await session(
      false,
      Math.min(n, 15),
      values['skip-zorder'] ? [] : PROBES.filter((p) => p.scenario.startsWith('landscape')),
    );
    results['zorderPublicApi'] = pub['zorder'];
    delete pub['zorder'];
    results['publicApi'] = pub;
  }
  if (values['tap-hold-experiment']) {
    // Same private path with a 0 ms hold: splits tap time into hold and XCTest overhead, and
    // shows whether a zero-length touch still counts as a tap (the counter must match).
    results['privateApiHold0'] = await session(true, Math.min(n, 15), [], 0);
  }

  writeFileSync(resolve(values.out), JSON.stringify(results, null, 2));
  const md = summaryMarkdown(results);
  console.log(md);
  if (values.summary) appendFileSync(resolve(values.summary), md + '\n');
  if (
    off['error'] !== undefined ||
    off['latencyError'] !== undefined ||
    (results['zorder'] === undefined && !values['skip-zorder'])
  ) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    process.exitCode = 1;
  });
}
